package com.team.briefing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.team.briefing.domain.Todo;
import com.team.briefing.store.TodoRepository;
import com.team.briefing.support.ContractFixtures;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.output.MigrateResult;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/**
 * V2 (timed todos) must upgrade an existing V1 database without touching V1: old rows keep
 * working with null due_at/reminder_at/reminder_sent_at and never become due reminders.
 */
class TimedTodoMigrationTest {

    @Test
    void v2MigrationUpgradesLegacyV1DatabaseSmoothly() throws Exception {
        Path dir = Files.createTempDirectory("briefing-migration-");
        Path db = dir.resolve("legacy.db");
        String url = "jdbc:sqlite:" + db.toAbsolutePath().toString().replace('\\', '/');
        try {
            // 1) Apply only V1, simulating an existing 8.2/8.3 database.
            Flyway.configure()
                    .dataSource(url, null, null)
                    .locations("classpath:db/migration")
                    .target("1")
                    .load()
                    .migrate();
            try (Connection connection = DriverManager.getConnection(url);
                    Statement statement = connection.createStatement()) {
                statement.executeUpdate("INSERT INTO todos (text, done, due_date, created_at, updated_at) "
                        + "VALUES ('旧库待办', 0, '2026-12-29', '2026-12-29T08:00:00+08:00', "
                        + "'2026-12-29T08:00:00+08:00')");
                statement.executeUpdate("INSERT INTO todos (text, done, due_date, created_at, updated_at) "
                        + "VALUES ('旧库已完成', 1, NULL, '2026-12-29T09:00:00+08:00', "
                        + "'2026-12-29T09:00:00+08:00')");
            }

            // 2) Start the application migrations again: V1 is skipped, V2 and V3 are applied.
            MigrateResult result = Flyway.configure()
                    .dataSource(url, null, null)
                    .locations("classpath:db/migration")
                    .load()
                    .migrate();
            assertEquals(2, result.migrationsExecuted);

            // 3) Columns are appended after the V1 layout in V2 order; pending index exists.
            assertEquals(List.of("id", "text", "done", "due_date", "created_at", "updated_at",
                    "due_at", "reminder_at", "reminder_sent_at", "reminder_mode",
                    "reminder_lead_minutes", "reminder_interval_minutes"), columns(url, "todos"));
            assertTrue(indexNames(url, "todos").contains("idx_todos_reminders_pending"));
            assertTrue(indexNames(url, "todos").contains("idx_todos_due_date"));

            Integer applied = new JdbcTemplate(new DriverManagerDataSource(url))
                    .queryForObject("SELECT COUNT(*) FROM flyway_schema_history WHERE success = 1", Integer.class);
            assertEquals(3, applied);

            // 4) Legacy rows are readable through the repository with null timed fields and
            //    never show up as due reminders.
            TodoRepository repository = new TodoRepository(new JdbcTemplate(new DriverManagerDataSource(url)));
            List<Todo> todos = repository.findAll();
            assertEquals(2, todos.size());
            Todo legacy = todos.get(0);
            assertEquals("旧库待办", legacy.text());
            assertFalse(legacy.done());
            assertEquals("2026-12-29", legacy.dueDate());
            assertNull(legacy.dueAt());
            assertNull(legacy.reminderAt());
            assertEquals("none", legacy.reminderMode());
            assertEquals("2026-12-29T08:00:00+08:00", legacy.createdAt());
            assertEquals("2026-12-29T08:00:00+08:00", legacy.updatedAt());
            assertTrue(todos.get(1).done());
            assertTrue(repository.findDueReminders("2030-01-01T00:00:00.000+08:00").isEmpty());
            assertNull(repository.findRowById(legacy.id()).orElseThrow().reminderSentAt());

            // 5) New timed rows work on the upgraded database (insert/update/ack).
            long timedId = repository.insert("升级后限时待办", "2026-12-30", "2026-12-30T10:30:00.000+08:00",
                    "2026-12-30T10:15:00.000+08:00", "2026-12-30T09:00:00.000+08:00");
            assertEquals(List.of(timedId),
                    repository.findDueReminders("2026-12-30T10:15:00.000+08:00").stream().map(Todo::id).toList());
            assertEquals(1, repository.markReminderSent(timedId, "2026-12-30T10:16:00.000+08:00"));
            assertTrue(repository.findDueReminders("2026-12-30T10:20:00.000+08:00").isEmpty());
            Optional<TodoRepository.TodoRow> row = repository.findRowById(timedId);
            assertTrue(row.isPresent());
            assertEquals("2026-12-30T10:16:00.000+08:00", row.get().reminderSentAt());
            assertEquals("due", row.get().reminderMode());
        } finally {
            ContractFixtures.deleteRecursively(dir);
        }
    }

    @Test
    void v3BackfillsExistingV2TimedRowsAndPreservesTheirEffectiveLead() throws Exception {
        Path dir = Files.createTempDirectory("briefing-migration-v2-to-v3-");
        Path db = dir.resolve("v2-timed.db");
        String url = "jdbc:sqlite:" + db.toAbsolutePath().toString().replace('\\', '/');
        try {
            Flyway.configure()
                    .dataSource(url, null, null)
                    .locations("classpath:db/migration")
                    .target("2")
                    .load()
                    .migrate();
            try (Connection connection = DriverManager.getConnection(url);
                    Statement statement = connection.createStatement()) {
                // A V2 pending reminder with a 45-minute lead (non-default setting).
                statement.executeUpdate("INSERT INTO todos (text, done, due_date, due_at, reminder_at, "
                        + "reminder_sent_at, created_at, updated_at) VALUES ('V2 待确认', 0, '2026-12-30', "
                        + "'2026-12-30T10:45:00.000+08:00', '2026-12-30T10:00:00.000+08:00', NULL, "
                        + "'2026-12-29T09:00:00.000+08:00', '2026-12-29T09:00:00.000+08:00')");
                // An already acknowledged reminder must stay acknowledged after backfill.
                statement.executeUpdate("INSERT INTO todos (text, done, due_date, due_at, reminder_at, "
                        + "reminder_sent_at, created_at, updated_at) VALUES ('V2 已确认', 0, '2026-12-30', "
                        + "'2026-12-30T10:30:00.000+08:00', '2026-12-30T10:15:00.000+08:00', "
                        + "'2026-12-30T10:16:00.000+08:00', '2026-12-29T09:00:00.000+08:00', "
                        + "'2026-12-29T09:00:00.000+08:00')");
                // A legacy date-only row stays as no reminder.
                statement.executeUpdate("INSERT INTO todos (text, done, due_date, created_at, updated_at) "
                        + "VALUES ('V2 只有日期', 0, '2026-12-31', '2026-12-29T09:00:00.000+08:00', "
                        + "'2026-12-29T09:00:00.000+08:00')");
            }

            MigrateResult result = Flyway.configure()
                    .dataSource(url, null, null)
                    .locations("classpath:db/migration")
                    .load()
                    .migrate();
            assertEquals(1, result.migrationsExecuted);
            assertTrue(indexNames(url, "todos").contains("idx_todos_reminders_v3_pending"));

            JdbcTemplate jdbc = new JdbcTemplate(new DriverManagerDataSource(url));
            assertEquals(3, jdbc.queryForObject(
                    "SELECT COUNT(*) FROM flyway_schema_history WHERE success = 1", Integer.class));
            TodoRepository repository = new TodoRepository(jdbc);

            Todo pending = repository.findAll().stream()
                    .filter(todo -> "V2 待确认".equals(todo.text())).findFirst().orElseThrow();
            TodoRepository.TodoRow pendingRow = repository.findRowById(pending.id()).orElseThrow();
            assertEquals("due", pending.reminderMode());
            assertEquals(45, pending.reminderLeadMinutes());
            assertNull(pending.reminderIntervalMinutes());
            assertEquals("2026-12-30T10:00:00.000+08:00", pending.reminderAt());
            assertNull(pendingRow.reminderSentAt());

            Todo acknowledged = repository.findAll().stream()
                    .filter(todo -> "V2 已确认".equals(todo.text())).findFirst().orElseThrow();
            TodoRepository.TodoRow acknowledgedRow = repository.findRowById(acknowledged.id()).orElseThrow();
            assertEquals("due", acknowledged.reminderMode());
            assertEquals(15, acknowledged.reminderLeadMinutes());
            assertEquals("2026-12-30T10:16:00.000+08:00", acknowledgedRow.reminderSentAt());

            Todo dateOnly = repository.findAll().stream()
                    .filter(todo -> "V2 只有日期".equals(todo.text())).findFirst().orElseThrow();
            assertEquals("none", dateOnly.reminderMode());
            assertNull(dateOnly.reminderLeadMinutes());
            assertNull(dateOnly.reminderIntervalMinutes());
            assertNull(dateOnly.reminderAt());

            // Only the pending V2 reminder is due; backfill did not reset the acknowledged row.
            assertEquals(List.of(pending.id()), repository.findDueReminders(
                    "2026-12-30T10:00:00.000+08:00").stream().map(Todo::id).toList());
            // The still-unacknowledged pending row remains due; the acknowledged one does not.
            assertEquals(List.of(pending.id()), repository.findDueReminders(
                    "2026-12-30T10:20:00.000+08:00").stream().map(Todo::id).toList());
        } finally {
            ContractFixtures.deleteRecursively(dir);
        }
    }

    private static List<String> columns(String url, String table) throws Exception {
        List<String> columns = new ArrayList<>();
        try (Connection connection = DriverManager.getConnection(url);
                Statement statement = connection.createStatement();
                ResultSet rs = statement.executeQuery("PRAGMA table_info(" + table + ")")) {
            while (rs.next()) {
                columns.add(rs.getString("name"));
            }
        }
        return columns;
    }

    private static List<String> indexNames(String url, String table) throws Exception {
        List<String> indexes = new ArrayList<>();
        try (Connection connection = DriverManager.getConnection(url);
                Statement statement = connection.createStatement();
                ResultSet rs = statement.executeQuery("PRAGMA index_list(" + table + ")")) {
            while (rs.next()) {
                indexes.add(rs.getString("name"));
            }
        }
        return indexes;
    }
}
