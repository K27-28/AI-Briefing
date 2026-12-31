package com.team.briefing.store;

import com.team.briefing.domain.Todo;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

/**
 * Todo persistence. Public columns cover deadline, next reminder time and the reminder
 * policy. {@code reminder_sent_at} is internal bookkeeping (last one-shot delivery time).
 */
@Repository
public class TodoRepository {

    private static final String COLUMNS =
            "id, text, done, due_date, due_at, reminder_at, reminder_mode, reminder_lead_minutes, "
                    + "reminder_interval_minutes, created_at, updated_at";
    private static final String SELECT_COLUMNS = COLUMNS + ", reminder_sent_at";

    private final JdbcTemplate jdbc;

    private final RowMapper<TodoRow> rowMapper = (rs, rowNum) -> new TodoRow(
            rs.getLong("id"),
            rs.getString("text"),
            rs.getInt("done") != 0,
            rs.getString("due_date"),
            rs.getString("due_at"),
            rs.getString("reminder_at"),
            rs.getString("reminder_mode"),
            nullableInt(rs.getObject("reminder_lead_minutes")),
            nullableInt(rs.getObject("reminder_interval_minutes")),
            rs.getString("created_at"),
            rs.getString("updated_at"),
            rs.getString("reminder_sent_at"));

    public TodoRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    private static Integer nullableInt(Object value) {
        return value == null ? null : ((Number) value).intValue();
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
     * Pending reminders. A due-relative reminder fires once until acknowledged; an interval
     * reminder remains eligible every time its next reminder timestamp arrives. Completed
     * todos never fire. Overdue unacknowledged reminders are included.
     */
    public List<Todo> findDueReminders(String now) {
        return jdbc.query(
                "SELECT " + SELECT_COLUMNS + " FROM todos "
                        + "WHERE done = 0 AND reminder_at IS NOT NULL AND reminder_at <= ? "
                        + "AND ((reminder_mode = 'due' AND reminder_sent_at IS NULL) "
                        + "OR reminder_mode = 'interval') "
                        + "ORDER BY reminder_at ASC, id ASC",
                rowMapper, now).stream().map(TodoRow::toTodo).toList();
    }

    /** Legacy insert used by older tests/tools: timed inputs imply a due-relative reminder. */
    public long insert(String text, String dueDate, String now) {
        return insert(text, dueDate, null, null, "none", null, null, now);
    }

    public long insert(String text, String dueDate, String dueAt, String reminderAt, String now) {
        boolean timed = dueAt != null && reminderAt != null;
        return insert(text, dueDate, dueAt, reminderAt, timed ? "due" : "none",
                timed ? 15 : null, null, now);
    }

    public long insert(String text, String dueDate, String dueAt, String reminderAt,
            String reminderMode, Integer reminderLeadMinutes, Integer reminderIntervalMinutes,
            String now) {
        return JdbcSupport.insertAndReturnId(jdbc,
                "INSERT INTO todos (text, done, due_date, due_at, reminder_at, reminder_mode, "
                        + "reminder_lead_minutes, reminder_interval_minutes, created_at, updated_at) "
                        + "VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?)",
                text, dueDate, dueAt, reminderAt, reminderMode, reminderLeadMinutes,
                reminderIntervalMinutes, now, now);
    }

    /** Legacy update without timed fields: leaves reminder fields untouched. */
    public int update(long id, String text, boolean done, String dueDate, String updatedAt) {
        return jdbc.update(
                "UPDATE todos SET text = ?, done = ?, due_date = ?, updated_at = ? WHERE id = ?",
                text, done ? 1 : 0, dueDate, updatedAt, id);
    }

    /**
     * Full update. When {@code resetReminder} is true the reminder schedule is replaced and
     * the internal sent marker is reset. Otherwise only content/deadline metadata is written:
     * a concurrent interval acknowledgement may have advanced {@code reminder_at}, so text or
     * completion-only patches must not overwrite it from a stale snapshot.
     */
    public int update(long id, String text, boolean done, String dueDate, String dueAt,
            String reminderAt, String reminderMode, Integer reminderLeadMinutes,
            Integer reminderIntervalMinutes, boolean resetReminder, String updatedAt) {
        if (resetReminder) {
            return jdbc.update(
                    "UPDATE todos SET text = ?, done = ?, due_date = ?, due_at = ?, reminder_at = ?, "
                            + "reminder_mode = ?, reminder_lead_minutes = ?, reminder_interval_minutes = ?, "
                            + "reminder_sent_at = NULL, updated_at = ? WHERE id = ?",
                    text, done ? 1 : 0, dueDate, dueAt, reminderAt, reminderMode,
                    reminderLeadMinutes, reminderIntervalMinutes, updatedAt, id);
        }
        return jdbc.update(
                "UPDATE todos SET text = ?, done = ?, due_date = ?, due_at = ?, "
                        + "reminder_mode = ?, reminder_lead_minutes = ?, reminder_interval_minutes = ?, "
                        + "updated_at = ? WHERE id = ?",
                text, done ? 1 : 0, dueDate, dueAt, reminderMode,
                reminderLeadMinutes, reminderIntervalMinutes, updatedAt, id);
    }

    /**
     * Idempotently marks a one-shot reminder as sent/acknowledged.
     */
    public int markReminderSent(long id, String now) {
        return jdbc.update(
                "UPDATE todos SET reminder_sent_at = COALESCE(reminder_sent_at, ?) "
                        + "WHERE id = ? AND reminder_mode = 'due' AND reminder_at IS NOT NULL "
                        + "AND reminder_at <= ?",
                now, id, now);
    }

    /**
     * Advances an interval reminder only when its current reminder time is due. Repeated
     * acks between two reminders are therefore harmless (idempotent).
     */
    public int advanceIntervalReminder(long id, String now, String nextReminderAt) {
        return jdbc.update(
                "UPDATE todos SET reminder_at = ?, reminder_sent_at = ? "
                        + "WHERE id = ? AND reminder_mode = 'interval' "
                        + "AND reminder_at IS NOT NULL AND reminder_at <= ?",
                nextReminderAt, now, id, now);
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
            String reminderMode,
            Integer reminderLeadMinutes,
            Integer reminderIntervalMinutes,
            String createdAt,
            String updatedAt,
            String reminderSentAt) {

        public Todo toTodo() {
            return new Todo(id, text, done, dueDate, dueAt, reminderAt, reminderMode,
                    reminderLeadMinutes, reminderIntervalMinutes, createdAt, updatedAt);
        }
    }
}
