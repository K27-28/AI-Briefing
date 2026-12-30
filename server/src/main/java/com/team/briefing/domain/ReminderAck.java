package com.team.briefing.domain;

/** Result of acknowledging a due todo reminder. */
public record ReminderAck(long id, boolean acknowledged) {
}
