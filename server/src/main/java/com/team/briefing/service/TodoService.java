package com.team.briefing.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.team.briefing.config.BriefingProperties;
import com.team.briefing.domain.ReminderAck;
import com.team.briefing.domain.Todo;
import com.team.briefing.domain.TodoDeleted;
import com.team.briefing.store.TodoRepository;
import com.team.briefing.web.ApiException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.Iterator;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

/**
 * Todo CRUD plus flexible reminder policies.
 *
 * <p>{@code reminder_mode} is one of {@code none}, {@code due} or {@code interval}.
 * {@code due} keeps the original contract ({@code reminder_at = due_at - lead minutes}),
 * while {@code interval} lets a todo with no exact deadline remind repeatedly. {@code
 * reminder_at} is always the next reminder instant. The existing deadline-only fields keep
 * their prior semantics and legacy rows are migrated to a due-relative reminder.</p>
 */
@Service
public class TodoService {

    private static final Set<String> CREATE_FIELDS = Set.of(
            "text", "due_date", "due_at", "reminder_mode", "reminder_lead_minutes",
            "reminder_interval_minutes");
    private static final Set<String> PATCH_FIELDS = Set.of(
            "text", "done", "due_date", "due_at", "reminder_mode", "reminder_lead_minutes",
            "reminder_interval_minutes", "reminder_snooze_minutes");
    private static final Set<String> REMINDER_MODES = Set.of("none", "due", "interval");
    private static final Pattern DATE_PATTERN = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}$");
    private static final String DUE_AT_FORMAT_MESSAGE =
            "due_at 必须为带 +08:00 偏移的 ISO-8601 时间戳";
    private static final int DEFAULT_INTERVAL_MINUTES = 240;
    private static final int MIN_INTERVAL_MINUTES = 15;
    private static final int MAX_INTERVAL_MINUTES = 1440;
    private static final int MIN_SNOOZE_MINUTES = 1;
    private static final int MAX_SNOOZE_MINUTES = 1440;

    private final TodoRepository repository;
    private final TimeService time;
    private final BriefingProperties properties;

    @Autowired
    public TodoService(TodoRepository repository, TimeService time, BriefingProperties properties) {
        this.repository = repository;
        this.time = time;
        this.properties = properties;
    }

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
        Instant dueInstant = null;
        if (object.has("due_at")) {
            dueInstant = parseNullableDueAt(object.get("due_at"));
            if (dueInstant != null) {
                if (!dueInstant.isAfter(nowInstant)) {
                    throw ApiException.invalid("due_at 必须晚于当前时间");
                }
                dueAt = time.format(dueInstant);
                dueDate = time.businessDate(dueInstant);
            }
        } else if (object.has("due_date")) {
            dueDate = parseNullableDate(object.get("due_date"), "due_date");
        }

        String explicitMode = object.has("reminder_mode")
                ? requireReminderMode(object.get("reminder_mode")) : null;
        Integer lead = object.has("reminder_lead_minutes")
                ? parseNullableRange(object.get("reminder_lead_minutes"), "reminder_lead_minutes",
                        BriefingProperties.Todo.MIN_REMINDER_LEAD_MINUTES,
                        BriefingProperties.Todo.MAX_REMINDER_LEAD_MINUTES)
                : null;
        Integer interval = object.has("reminder_interval_minutes")
                ? parseNullableRange(object.get("reminder_interval_minutes"),
                        "reminder_interval_minutes", MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES)
                : null;

        String mode = explicitMode;
        if (mode == null) {
            if (dueAt != null) {
                mode = "due";
            } else if (interval != null) {
                mode = "interval";
            } else {
                mode = "none";
            }
        }
        String reminderAt;
        if ("due".equals(mode)) {
            if (dueInstant == null) {
                throw ApiException.invalid("reminder_mode=due 需要未来的 due_at");
            }
            if (interval != null) {
                throw ApiException.invalid("截止前提醒不能同时设置 reminder_interval_minutes");
            }
            if (lead == null) lead = defaultLeadMinutes();
            reminderAt = time.format(dueInstant.minus(Duration.ofMinutes(lead)));
        } else if ("interval".equals(mode)) {
            if (dueAt != null) {
                throw ApiException.invalid("有明确截止时间时不能使用 reminder_mode=interval");
            }
            if (lead != null) {
                throw ApiException.invalid("间隔提醒不能同时设置 reminder_lead_minutes");
            }
            if (interval == null) interval = DEFAULT_INTERVAL_MINUTES;
            reminderAt = time.format(nowInstant.plus(Duration.ofMinutes(interval)));
        } else {
            if (lead != null || interval != null) {
                throw ApiException.invalid("不提醒时不能设置提前量或间隔");
            }
            reminderAt = null;
        }

        String now = time.format(nowInstant);
        long id = repository.insert(text, dueDate, dueAt, reminderAt, mode, lead, interval, now);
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
        boolean hasMode = object.has("reminder_mode");
        boolean hasLead = object.has("reminder_lead_minutes");
        boolean hasInterval = object.has("reminder_interval_minutes");
        boolean hasSnooze = object.has("reminder_snooze_minutes");

        String newText = hasText ? requireNonBlankText(object.get("text"), "text") : null;
        Boolean newDone = null;
        if (hasDone) {
            JsonNode doneNode = object.get("done");
            if (doneNode == null || !doneNode.isBoolean()) {
                throw ApiException.invalid("done 必须为布尔值");
            }
            newDone = doneNode.booleanValue();
        }
        String newDueDate = hasDueDate ? parseNullableDate(object.get("due_date"), "due_date") : null;
        Instant newDueAt = hasDueAt ? parseNullableDueAt(object.get("due_at")) : null;

        TodoRepository.TodoRow existing = repository.findRowById(id).orElseThrow(ApiException::notFound);
        Instant nowInstant = time.now();
        String text = hasText ? newText : existing.text();
        boolean done = hasDone ? newDone : existing.done();
        String dueDate = existing.dueDate();
        String dueAt = existing.dueAt();
        boolean dueChanged = false;

        if (hasDueAt) {
            if (newDueAt == null) {
                dueAt = null;
                dueDate = null;
                dueChanged = existing.dueAt() != null || existing.dueDate() != null;
            } else {
                Instant existingDueAt = parseStoredInstant(existing.dueAt());
                if (existingDueAt != null && existingDueAt.equals(newDueAt)) {
                    dueChanged = false;
                } else {
                    if (!newDueAt.isAfter(nowInstant)) {
                        throw ApiException.invalid("due_at 必须晚于当前时间");
                    }
                    dueAt = time.format(newDueAt);
                    dueDate = time.businessDate(newDueAt);
                    dueChanged = true;
                }
            }
        } else if (hasDueDate) {
            dueDate = newDueDate;
        }

        String requestedMode = hasMode ? requireReminderMode(object.get("reminder_mode")) : null;
        Integer requestedLead = hasLead
                ? parseNullableRange(object.get("reminder_lead_minutes"), "reminder_lead_minutes",
                        BriefingProperties.Todo.MIN_REMINDER_LEAD_MINUTES,
                        BriefingProperties.Todo.MAX_REMINDER_LEAD_MINUTES)
                : null;
        Integer requestedInterval = hasInterval
                ? parseNullableRange(object.get("reminder_interval_minutes"),
                        "reminder_interval_minutes", MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES)
                : null;
        // Explicit null clears an override; it does not conflict with the newly selected mode.
        boolean leadRequested = hasLead && requestedLead != null;
        boolean intervalRequested = hasInterval && requestedInterval != null;

        String existingMode = existing.reminderMode();
        if (existingMode == null || !REMINDER_MODES.contains(existingMode)) existingMode = "none";
        String mode = requestedMode != null ? requestedMode : existingMode;
        if (requestedMode == null) {
            if (hasDueAt) {
                if (dueAt == null) {
                    mode = intervalRequested ? "interval" : "none";
                } else if (dueChanged) {
                    mode = "due";
                }
            } else if (intervalRequested && dueAt == null) {
                mode = "interval";
            } else if (leadRequested && dueAt != null) {
                mode = "due";
            }
        }

        Integer existingLead = existing.reminderLeadMinutes();
        Integer existingInterval = existing.reminderIntervalMinutes();
        Integer lead = null;
        Integer interval = null;
        if ("due".equals(mode)) {
            if (dueAt == null) {
                throw ApiException.invalid("reminder_mode=due 需要未来的 due_at");
            }
            if (intervalRequested) {
                throw ApiException.invalid("截止前提醒不能同时设置 reminder_interval_minutes");
            }
            if (leadRequested) lead = requestedLead;
            else if (!hasLead && "due".equals(existingMode)) lead = existingLead;
            if (lead == null) lead = defaultLeadMinutes();
            interval = null;
        } else if ("interval".equals(mode)) {
            if (dueAt != null) {
                throw ApiException.invalid("有明确截止时间时不能使用 reminder_mode=interval");
            }
            if (leadRequested) {
                throw ApiException.invalid("间隔提醒不能同时设置 reminder_lead_minutes");
            }
            if (intervalRequested) interval = requestedInterval;
            else if (!hasInterval && "interval".equals(existingMode)) interval = existingInterval;
            if (interval == null) interval = DEFAULT_INTERVAL_MINUTES;
            lead = null;
        } else {
            if (leadRequested || intervalRequested) {
                throw ApiException.invalid("不提醒时不能设置提前量或间隔");
            }
            lead = null;
            interval = null;
        }

        boolean scheduleChanged = dueChanged || !Objects.equals(existingMode, mode)
                || ("none".equals(mode) && existing.reminderAt() != null);
        if (!scheduleChanged && "due".equals(mode)) {
            int oldLead = existingLead == null ? defaultLeadMinutes() : existingLead;
            scheduleChanged = oldLead != lead;
        } else if (!scheduleChanged && "interval".equals(mode)) {
            int oldInterval = existingInterval == null ? DEFAULT_INTERVAL_MINUTES : existingInterval;
            scheduleChanged = oldInterval != interval;
        }

        String reminderAt = existing.reminderAt();
        if (scheduleChanged) {
            if ("due".equals(mode)) {
                Instant dueInstant = parseStoredInstant(dueAt);
                reminderAt = time.format(dueInstant.minus(Duration.ofMinutes(lead)));
            } else if ("interval".equals(mode)) {
                reminderAt = time.format(nowInstant.plus(Duration.ofMinutes(interval)));
            } else {
                reminderAt = null;
            }
        }

        boolean resetReminder = scheduleChanged;
        if (hasSnooze) {
            int snooze = requireRange(object.get("reminder_snooze_minutes"),
                    "reminder_snooze_minutes", MIN_SNOOZE_MINUTES, MAX_SNOOZE_MINUTES);
            if ("none".equals(mode)) {
                throw ApiException.invalid("当前待办未开启提醒，不能延后提醒");
            }
            reminderAt = time.format(nowInstant.plus(Duration.ofMinutes(snooze)));
            resetReminder = true;
        }

        String updatedAt = time.format(nowInstant);
        repository.update(id, text, done, dueDate, dueAt, reminderAt, mode, lead, interval,
                resetReminder, updatedAt);
        return repository.findById(id)
                .orElseThrow(() -> new IllegalStateException("Updated todo not found"));
    }

    public TodoDeleted delete(long id) {
        if (repository.deleteById(id) == 0) {
            throw ApiException.notFound();
        }
        return new TodoDeleted(id, true);
    }

    /** Pending reminders: not done, next reminder time <= now, respecting mode semantics. */
    public List<Todo> listDueReminders() {
        return repository.findDueReminders(time.format(time.now()));
    }

    /**
     * Acknowledge a shown reminder. A due reminder is one-shot; an interval reminder advances
     * its next delivery time. Repeated acknowledgements without a new due time are harmless.
     */
    public ReminderAck ackReminder(long id) {
        TodoRepository.TodoRow row = repository.findRowById(id).orElseThrow(ApiException::notFound);
        Instant nowInstant = time.now();
        String now = time.format(nowInstant);
        if ("interval".equals(row.reminderMode())) {
            int interval = row.reminderIntervalMinutes() == null
                    ? DEFAULT_INTERVAL_MINUTES : row.reminderIntervalMinutes();
            String next = time.format(nowInstant.plus(Duration.ofMinutes(interval)));
            repository.advanceIntervalReminder(id, now, next);
        } else {
            repository.markReminderSent(id, now);
        }
        return new ReminderAck(id, true);
    }

    private int defaultLeadMinutes() {
        int lead = properties.getTodo().getReminderLeadMinutes();
        return Math.max(BriefingProperties.Todo.MIN_REMINDER_LEAD_MINUTES,
                Math.min(BriefingProperties.Todo.MAX_REMINDER_LEAD_MINUTES, lead));
    }

    private static void rejectConflictingDueFields(ObjectNode object) {
        if (object.has("due_date") && object.has("due_at")) {
            throw ApiException.invalid("due_date 与 due_at 不能同时提交");
        }
    }

    private Instant parseNullableDueAt(JsonNode node) {
        if (node == null || node.isNull()) return null;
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
        if (stored == null || stored.isBlank()) return null;
        try {
            return time.parseTimestamp(stored).truncatedTo(ChronoUnit.MILLIS);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static String requireReminderMode(JsonNode node) {
        if (node == null || !node.isTextual() || !REMINDER_MODES.contains(node.textValue())) {
            throw ApiException.invalid("reminder_mode 必须为 none、due 或 interval");
        }
        return node.textValue();
    }

    private static Integer parseNullableRange(JsonNode node, String field, int min, int max) {
        if (node == null || node.isNull()) return null;
        return requireRange(node, field, min, max);
    }

    private static int requireRange(JsonNode node, String field, int min, int max) {
        if (node == null || !node.isIntegralNumber() || !node.canConvertToInt()) {
            throw ApiException.invalid(field + " 必须为整数");
        }
        int value = node.intValue();
        if (value < min || value > max) {
            throw ApiException.invalid(field + " 超出范围 " + min + "–" + max);
        }
        return value;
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
        if (node == null || node.isNull()) return null;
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
