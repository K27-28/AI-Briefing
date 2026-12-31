package com.team.briefing.domain;

import com.fasterxml.jackson.annotation.JsonProperty;

/**
 * Todo item as returned by the API. {@code due_date} is the legacy date field kept for
 * compatibility; {@code due_at} is the timed deadline (ISO-8601 with +08:00 offset) and
 * {@code reminder_at} is derived as {@code due_at - reminder-lead-minutes}. Both new
 * fields are always emitted (nullable). The internal {@code reminder_sent_at} column is
 * never exposed in JSON.
 */
public record Todo(
        long id,
        String text,
        boolean done,
        @JsonProperty("due_date") String dueDate,
        @JsonProperty("due_at") String dueAt,
        @JsonProperty("reminder_at") String reminderAt,
        @JsonProperty("reminder_mode") String reminderMode,
        @JsonProperty("reminder_lead_minutes") Integer reminderLeadMinutes,
        @JsonProperty("reminder_interval_minutes") Integer reminderIntervalMinutes,
        @JsonProperty("created_at") String createdAt,
        @JsonProperty("updated_at") String updatedAt) {
}
