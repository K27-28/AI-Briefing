package com.team.briefing.service;

import com.team.briefing.config.BriefingProperties;
import com.team.briefing.domain.ReminderAck;
import com.team.briefing.domain.Todo;
import com.team.briefing.domain.TodoDeleted;
import com.team.briefing.store.TodoRepository;
import com.team.briefing.web.ApiException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

/**
 * Todo CRUD + timed reminders with strict request validation:
 * <ul>
 *   <li>unknown fields rejected, text trimmed and non-blank, PATCH updates only the fields
 *       that are present;</li>
 *   <li>{@code due_date} is the legacy {@code YYYY-MM-DD} date; {@code due_at} is the timed
 *       deadline (strict ISO-8601 with a {@code +08:00} offset, must be in the future when
 *       created or changed); both fields may never appear in the same request;</li>
 *   <li>setting {@code due_at} derives {@code due_date} from the Asia/Shanghai date and
 *       computes {@code reminder_at = due_at - reminder-lead-minutes}; clearing
 *       {@code due_at} clears due_date/reminder_at and resets the internal sent marker;</li>
 *   <li>changing {@code due_at} to a new value resets {@code reminder_sent_at}; an
 *       unchanged {@code due_at} (or PATCH without it) never resets the marker and may
 *       keep a past deadline.</li>
 * </ul>
 */
@Service
public class TodoService {

    private static final Set<String> CREATE_FIELDS = Set.of("text", "due_date", "due_at");
    private static final Set<String> PATCH_FIELDS = Set.of("text", "done", "due_date", "due_at");
    private static final Pattern DATE_PATTERN = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}$");
    private static final String DUE_AT_FORMAT_MESSAGE =
            "due_at 必须为带 +08:00 偏移的 ISO-8601 时间戳";

    private final TodoRepository repository;
    private final TimeService time;
    private final BriefingProperties properties;

    @Autowired
    public TodoService(TodoRepository repository, TimeService time, BriefingProperties properties) {
        this.repository = repository;
        this.time = time;
        this.properties = properties;
    }

    /** Convenience constructor for direct use with default reminder lead minutes (15). */
    public TodoService(TodoRepository repository, TimeService time) {
        this(repository, time, new BriefingProperties());
    }

    public List<Todo> list() {
        return repository.findAll();
    }

    public Todo create(JsonNode body) {
        ObjectNode object = requireObject(body);
        rejectUnknownFields(object, CREATE_FIELDS);
        if (!object.has("text")) {
            throw ApiException.invalid("text 不能为空");
        }
        String text = requireNonBlankText(object.get("text"), "text");
        rejectConflictingDueFields(object);

        Instant nowInstant = time.now();
        String dueDate = null;
        String dueAt = null;
        String reminderAt = null;
        if (object.has("due_at")) {
            Instant dueInstant = parseNullableDueAt(object.get("due_at"));
            if (dueInstant != null) {
                if (!dueInstant.isAfter(nowInstant)) {
                    throw ApiException.invalid("due_at 必须晚于当前时间");
                }
                dueAt = time.format(dueInstant);
                dueDate = time.businessDate(dueInstant);
                reminderAt = reminderAtFor(dueInstant);
            }
        } else if (object.has("due_date")) {
            dueDate = parseNullableDate(object.get("due_date"), "due_date");
        }

        String now = time.format(nowInstant);
        long id = repository.insert(text, dueDate, dueAt, reminderAt, now);
        return repository.findById(id)
                .orElseThrow(() -> new IllegalStateException("Created todo not found"));
    }

    public Todo patch(long id, JsonNode body) {
        ObjectNode object = requireObject(body);
        rejectUnknownFields(object, PATCH_FIELDS);
        if (object.size() == 0) {
            throw ApiException.invalid("至少需要提供一个待更新字段");
        }
        rejectConflictingDueFields(object);

        boolean hasText = object.has("text");
        boolean hasDone = object.has("done");
        boolean hasDueDate = object.has("due_date");
        boolean hasDueAt = object.has("due_at");

        String newText = null;
        Boolean newDone = null;
        String newDueDate = null;
        Instant newDueAt = null;
        if (hasText) {
            newText = requireNonBlankText(object.get("text"), "text");
        }
        if (hasDone) {
            JsonNode doneNode = object.get("done");
            if (doneNode == null || !doneNode.isBoolean()) {
                throw ApiException.invalid("done 必须为布尔值");
            }
            newDone = doneNode.booleanValue();
        }
        if (hasDueDate) {
            newDueDate = parseNullableDate(object.get("due_date"), "due_date");
        }
        if (hasDueAt) {
            newDueAt = parseNullableDueAt(object.get("due_at"));
        }

        Todo existing = repository.findById(id).orElseThrow(ApiException::notFound);
        Instant nowInstant = time.now();
        String text = hasText ? newText : existing.text();
        boolean done = hasDone ? newDone : existing.done();
        String dueDate = existing.dueDate();
        String dueAt = existing.dueAt();
        String reminderAt = existing.reminderAt();
        boolean resetReminder = false;

        if (hasDueAt) {
            if (newDueAt == null) {
                // Explicit due_at: null clears the timed fields and their derived date.
                dueAt = null;
                reminderAt = null;
                dueDate = null;
                resetReminder = true;
            } else {
                Instant existingDueAt = parseStoredInstant(existing.dueAt());
                if (existingDueAt != null && existingDueAt.equals(newDueAt)) {
                    // Unchanged due_at: keep existing reminder_at/marker; a past due is allowed.
                    resetReminder = false;
                } else {
                    if (!newDueAt.isAfter(nowInstant)) {
                        throw ApiException.invalid("due_at 必须晚于当前时间");
                    }
                    dueAt = time.format(newDueAt);
                    reminderAt = reminderAtFor(newDueAt);
                    dueDate = time.businessDate(newDueAt);
                    resetReminder = true;
                }
            }
        } else if (hasDueDate) {
            // Legacy due_date-only PATCH keeps its old field-level semantics.
            dueDate = newDueDate;
        }

        String updatedAt = time.format(nowInstant);
        repository.update(id, text, done, dueDate, dueAt, reminderAt, resetReminder, updatedAt);
        return repository.findById(id)
                .orElseThrow(() -> new IllegalStateException("Updated todo not found"));
    }

    public TodoDeleted delete(long id) {
        if (repository.deleteById(id) == 0) {
            throw ApiException.notFound();
        }
        return new TodoDeleted(id, true);
    }

    /** Pending reminders: not done, reminder_at <= now, not yet acknowledged/sent. */
    public List<Todo> listDueReminders() {
        return repository.findDueReminders(time.format(time.now()));
    }

    /** Idempotently acknowledges a reminder; 404 when the todo does not exist. */
    public ReminderAck ackReminder(long id) {
        if (repository.findById(id).isEmpty()) {
            throw ApiException.notFound();
        }
        repository.markReminderSent(id, time.format(time.now()));
        return new ReminderAck(id, true);
    }

    private String reminderAtFor(Instant dueInstant) {
        int lead = properties.getTodo().getReminderLeadMinutes();
        lead = Math.max(BriefingProperties.Todo.MIN_REMINDER_LEAD_MINUTES,
                Math.min(BriefingProperties.Todo.MAX_REMINDER_LEAD_MINUTES, lead));
        return time.format(dueInstant.minus(Duration.ofMinutes(lead)));
    }

    private static void rejectConflictingDueFields(ObjectNode object) {
        if (object.has("due_date") && object.has("due_at")) {
            throw ApiException.invalid("due_date 与 due_at 不能同时提交");
        }
    }

    private Instant parseNullableDueAt(JsonNode node) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isTextual()) {
            throw ApiException.invalid(DUE_AT_FORMAT_MESSAGE + "或 null");
        }
        try {
            return time.parseTimestamp(node.textValue()).truncatedTo(ChronoUnit.MILLIS);
        } catch (IllegalArgumentException e) {
            throw ApiException.invalid(DUE_AT_FORMAT_MESSAGE);
        }
    }

    private Instant parseStoredInstant(String stored) {
        if (stored == null || stored.isBlank()) {
            return null;
        }
        try {
            return time.parseTimestamp(stored).truncatedTo(ChronoUnit.MILLIS);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static ObjectNode requireObject(JsonNode body) {
        if (body == null || !body.isObject()) {
            throw ApiException.invalid("请求体必须为 JSON 对象");
        }
        return (ObjectNode) body;
    }

    private static void rejectUnknownFields(ObjectNode object, Set<String> allowed) {
        Iterator<String> fieldNames = object.fieldNames();
        while (fieldNames.hasNext()) {
            String name = fieldNames.next();
            if (!allowed.contains(name)) {
                throw ApiException.invalid("请求包含未知字段：" + name);
            }
        }
    }

    private static String requireNonBlankText(JsonNode node, String field) {
        if (node == null || !node.isTextual()) {
            throw ApiException.invalid(field + " 必须为非空字符串");
        }
        String value = node.textValue().strip();
        if (value.isEmpty()) {
            throw ApiException.invalid(field + " 不能为空");
        }
        return value;
    }

    private static String parseNullableDate(JsonNode node, String field) {
        if (node == null || node.isNull()) {
            return null;
        }
        if (!node.isTextual()) {
            throw ApiException.invalid(field + " 必须为 YYYY-MM-DD 日期或 null");
        }
        String value = node.textValue();
        if (!DATE_PATTERN.matcher(value).matches()) {
            throw ApiException.invalid(field + " 必须为 YYYY-MM-DD 日期");
        }
        try {
            LocalDate.parse(value);
        } catch (DateTimeParseException e) {
            throw ApiException.invalid(field + " 不是有效日期");
        }
        return value;
    }
}
