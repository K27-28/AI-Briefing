package com.team.briefing.store;

import com.team.briefing.domain.Todo;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

/**
 * Todo persistence. Response columns are {@code id, text, done, due_date, due_at,
 * reminder_at, created_at, updated_at}; {@code reminder_sent_at} is an internal V2 column
 * that is read for reminder bookkeeping but never mapped into the API {@link Todo}.
 */
@Repository
public class TodoRepository {

    private static final String COLUMNS =
            "id, text, done, due_date, due_at, reminder_at, created_at, updated_at";
    private static final String SELECT_COLUMNS = COLUMNS + ", reminder_sent_at";

    private final JdbcTemplate jdbc;

    private final RowMapper<TodoRow> rowMapper = (rs, rowNum) -> new TodoRow(
            rs.getLong("id"),
            rs.getString("text"),
            rs.getInt("done") != 0,
            rs.getString("due_date"),
            rs.getString("due_at"),
            rs.getString("reminder_at"),
            rs.getString("created_at"),
            rs.getString("updated_at"),
            rs.getString("reminder_sent_at"));

    public TodoRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<Todo> findAll() {
        return jdbc.query("SELECT " + SELECT_COLUMNS + " FROM todos ORDER BY id ASC", rowMapper)
                .stream().map(TodoRow::toTodo).toList();
    }

    public Optional<Todo> findById(long id) {
        return findRowById(id).map(TodoRow::toTodo);
    }

    /** Internal row view including {@code reminder_sent_at} (never exposed via API JSON). */
    public Optional<TodoRow> findRowById(long id) {
        return jdbc.query("SELECT " + SELECT_COLUMNS + " FROM todos WHERE id = ?", rowMapper, id)
                .stream().findFirst();
    }

    /**
     * Pending reminders: not done, reminder_at set and due (inclusive), and not yet
     * acknowledged/sent. Overdue unacknowledged reminders are included. Sorted by
     * reminder_at ascending, then id ascending.
     */
    public List<Todo> findDueReminders(String now) {
        return jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM todos "
                        + "WHERE done = 0 AND due_at IS NOT NULL AND reminder_at IS NOT NULL "
                        + "AND reminder_sent_at IS NULL AND reminder_at <= ? "
                        + "ORDER BY reminder_at ASC, id ASC",
                rowMapper, now).stream().map(TodoRow::toTodo).toList();
    }

    /** Legacy insert without timed fields: due_at and reminder_at stay null (no reminder). */
    public long insert(String text, String dueDate, String now) {
        return insert(text, dueDate, null, null, now);
    }

    public long insert(String text, String dueDate, String dueAt, String reminderAt, String now) {
        return JdbcSupport.insertAndReturnId(jdbc,
                "INSERT INTO todos (text, done, due_date, due_at, reminder_at, created_at, updated_at) "
                        + "VALUES (?, 0, ?, ?, ?, ?, ?)",
                text, dueDate, dueAt, reminderAt, now, now);
    }

    /** Legacy update without due_at fields: leaves due_at/reminder_at/reminder_sent_at untouched. */
    public int update(long id, String text, boolean done, String dueDate, String updatedAt) {
        return jdbc.update(
                "UPDATE todos SET text = ?, done = ?, due_date = ?, updated_at = ? WHERE id = ?",
                text, done ? 1 : 0, dueDate, updatedAt, id);
    }

    /**
     * Full update. When {@code resetReminder} is true (new or cleared {@code due_at}) the
     * internal {@code reminder_sent_at} marker is reset to NULL in the same statement.
     */
    public int update(long id, String text, boolean done, String dueDate, String dueAt,
            String reminderAt, boolean resetReminder, String updatedAt) {
        if (resetReminder) {
            return jdbc.update(
                    "UPDATE todos SET text = ?, done = ?, due_date = ?, due_at = ?, reminder_at = ?, "
                            + "reminder_sent_at = NULL, updated_at = ? WHERE id = ?",
                    text, done ? 1 : 0, dueDate, dueAt, reminderAt, updatedAt, id);
        }
        return jdbc.update(
                "UPDATE todos SET text = ?, done = ?, due_date = ?, due_at = ?, reminder_at = ?, "
                        + "updated_at = ? WHERE id = ?",
                text, done ? 1 : 0, dueDate, dueAt, reminderAt, updatedAt, id);
    }

    /**
     * Idempotently marks the reminder as sent/acknowledged: the first timestamp is kept
     * when called repeatedly. Returns the number of matched rows.
     */
    public int markReminderSent(long id, String now) {
        return jdbc.update(
                "UPDATE todos SET reminder_sent_at = COALESCE(reminder_sent_at, ?) WHERE id = ?",
                now, id);
    }

    public Optional<String> findReminderSentAt(long id) {
        return jdbc.query("SELECT reminder_sent_at FROM todos WHERE id = ?",
                (rs, rowNum) -> rs.getString("reminder_sent_at"), id).stream().findFirst();
    }

    public int deleteById(long id) {
        return jdbc.update("DELETE FROM todos WHERE id = ?", id);
    }

    public long count() {
        Long count = jdbc.queryForObject("SELECT COUNT(*) FROM todos", Long.class);
        return count == null ? 0L : count;
    }

    /** Internal persistence row including the non-exposed {@code reminderSentAt} column. */
    public record TodoRow(
            long id,
            String text,
            boolean done,
            String dueDate,
            String dueAt,
            String reminderAt,
            String createdAt,
            String updatedAt,
            String reminderSentAt) {

        public Todo toTodo() {
            return new Todo(id, text, done, dueDate, dueAt, reminderAt, createdAt, updatedAt);
        }
    }
}
