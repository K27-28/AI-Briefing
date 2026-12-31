package com.team.briefing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.team.briefing.service.TimeService;
import com.team.briefing.store.TodoRepository;
import com.team.briefing.support.ContractFixtures;
import com.team.briefing.support.MutableClock;
import com.team.briefing.support.TestApiClient;
import com.team.briefing.support.TestApiClient.Response;
import java.nio.file.Path;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/** Reminder policies beyond legacy due-relative reminders: custom lead, intervals, snooze. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@Import(TodoReminderModesIntegrationTest.ClockConfig.class)
class TodoReminderModesIntegrationTest {
    private static final String TOKEN =
            "7777777777777777777777777777777777777777777777777777777777777777";
    private static final Path DATA_DIR = ContractFixtures.createTempDir("briefing-reminder-modes-");
    private static final Path LOGS_DIR = ContractFixtures.createTempDir("briefing-reminder-modes-logs-");
    private static final Instant BASE =
            OffsetDateTime.parse("2026-12-30T10:00:00+08:00").toInstant();
    private static final MutableClock CLOCK = new MutableClock(BASE);

    @TestConfiguration
    static class ClockConfig {
        @Bean
        @Primary
        MutableClock mutableClock() {
            return CLOCK;
        }

        @Bean
        @Primary
        TimeService timeService(MutableClock clock) {
            return new TimeService(clock);
        }
    }

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) {
        registry.add("briefing.data-dir", DATA_DIR::toString);
        registry.add("briefing.logs-dir", LOGS_DIR::toString);
        registry.add("briefing.fixtures-dir", () -> ContractFixtures.dataFixturesDir().toString());
        registry.add("BRIEFING_LOCAL_TOKEN", () -> TOKEN);
        registry.add("briefing.scheduler.enabled", () -> "false");
        registry.add("briefing.llm.enabled", () -> "false");
    }

    @AfterAll
    static void cleanup() {
        ContractFixtures.deleteRecursively(DATA_DIR);
        ContractFixtures.deleteRecursively(LOGS_DIR);
    }

    @LocalServerPort
    private int port;
    @Autowired
    private JdbcTemplate jdbc;
    @Autowired
    private TodoRepository todoRepository;
    private TestApiClient api;

    @BeforeEach
    void reset() {
        CLOCK.setInstant(BASE);
        api = new TestApiClient(port);
        jdbc.update("DELETE FROM todos");
    }

    private Response post(String json) {
        return api.postJson("/api/todos", TOKEN, json);
    }

    private Response patch(long id, String json) {
        return api.patchJson("/api/todos/" + id, TOKEN, json);
    }

    private JsonNode todo(Response response) {
        assertTrue(response.status() == 200 || response.status() == 201, response.body());
        JsonNode body = response.json();
        ContractFixtures.assertValid("todoResponse", body);
        return body.get("data");
    }

    private JsonNode onlyTodo() {
        Response response = api.get("/api/todos", TOKEN);
        assertEquals(200, response.status(), response.body());
        JsonNode body = response.json();
        ContractFixtures.assertValid("todoListResponse", body);
        return body.get("data").get(0);
    }

    private JsonNode todoById(long id) {
        Response response = api.get("/api/todos", TOKEN);
        assertEquals(200, response.status(), response.body());
        for (JsonNode item : response.json().get("data")) {
            if (item.get("id").asLong() == id) return item;
        }
        throw new AssertionError("todo not found: " + id);
    }

    private List<Long> dueIds(String now) {
        CLOCK.setInstant(OffsetDateTime.parse(now + "+08:00").toInstant());
        Response response = api.get("/api/todos/reminders/due", TOKEN);
        assertEquals(200, response.status(), response.body());
        JsonNode body = response.json();
        ContractFixtures.assertValid("todoListResponse", body);
        return body.get("data").findValuesAsText("id").stream().map(Long::parseLong).toList();
    }

    @Test
    void intervalReminderRepeatsAndAckOnlyAdvancesWhenDue() {
        JsonNode created = todo(post(
                "{\"text\":\"预约体检\",\"reminder_mode\":\"interval\","
                        + "\"reminder_interval_minutes\":120}"));
        long id = created.get("id").asLong();
        assertEquals("interval", created.get("reminder_mode").asText());
        assertEquals(120, created.get("reminder_interval_minutes").asInt());
        assertTrue(created.get("reminder_lead_minutes").isNull());
        assertEquals("2026-12-30T12:00:00.000+08:00", created.get("reminder_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T11:59:00"));
        assertEquals(List.of(id), dueIds("2026-12-30T12:00:00"));

        Response ack = api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null);
        assertEquals(200, ack.status(), ack.body());
        JsonNode afterAck = onlyTodo();
        assertEquals("2026-12-30T14:00:00.000+08:00", afterAck.get("reminder_at").asText());

        // Repeated ack before the next due time must not move the schedule again.
        api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null);
        JsonNode unchanged = onlyTodo();
        assertEquals("2026-12-30T14:00:00.000+08:00", unchanged.get("reminder_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T13:59:00"));
        assertEquals(List.of(id), dueIds("2026-12-30T14:00:00"));
    }

    @Test
    void customLeadSnoozeAndSwitchingBetweenModesKeepNextReminderClear() {
        JsonNode created = todo(post(
                "{\"text\":\"交设计稿\",\"due_at\":\"2026-12-30T10:45:00+08:00\","
                        + "\"reminder_mode\":\"due\",\"reminder_lead_minutes\":30}"));
        long id = created.get("id").asLong();
        assertEquals("due", created.get("reminder_mode").asText());
        assertEquals(30, created.get("reminder_lead_minutes").asInt());
        assertEquals("2026-12-30T10:15:00.000+08:00", created.get("reminder_at").asText());
        assertEquals(List.of(id), dueIds("2026-12-30T10:15:00"));
        api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null);
        assertEquals(List.of(), dueIds("2026-12-30T10:20:00"));

        JsonNode snoozed = todo(patch(id, "{\"reminder_snooze_minutes\":10}"));
        assertEquals("2026-12-30T10:30:00.000+08:00", snoozed.get("reminder_at").asText());
        assertEquals("2026-12-30T10:45:00.000+08:00", snoozed.get("due_at").asText());
        assertEquals(List.of(id), dueIds("2026-12-30T10:30:00"));

        // Clear the exact deadline and switch to interval in the same request.
        JsonNode switched = todo(patch(id,
                "{\"due_at\":null,\"reminder_mode\":\"interval\","
                        + "\"reminder_interval_minutes\":60}"));
        assertEquals("interval", switched.get("reminder_mode").asText());
        assertEquals(60, switched.get("reminder_interval_minutes").asInt());
        assertTrue(switched.get("due_at").isNull());
        assertTrue(switched.get("reminder_lead_minutes").isNull());
        assertEquals("2026-12-30T11:30:00.000+08:00", switched.get("reminder_at").asText());
        assertEquals(List.of(id), dueIds("2026-12-30T11:30:00"));
    }

    @Test
    void invalidReminderCombinationsAreRejectedWithoutChangingExistingTodo() {
        JsonNode created = todo(post("{\"text\":\"整理桌面\"}"));
        long id = created.get("id").asLong();
        assertEquals("none", created.get("reminder_mode").asText());
        assertTrue(created.get("reminder_at").isNull());
        for (String invalid : List.of(
                "{\"reminder_mode\":\"due\"}",
                "{\"reminder_interval_minutes\":10}",
                "{\"reminder_lead_minutes\":30}",
                "{\"reminder_snooze_minutes\":10}")) {
            Response response = patch(id, invalid);
            assertEquals(400, response.status(), invalid + " => " + response.body());
            assertEquals("INVALID_REQUEST", response.json().get("error").get("code").asText());
        }
        assertEquals("none", onlyTodo().get("reminder_mode").asText());
    }

    @Test
    void explicitNullClearsOldModeFieldsAndSameValuesDoNotRescheduleAcknowledgedReminder() {
        JsonNode created = todo(post(
                "{\"text\":\"交设计稿\",\"due_at\":\"2026-12-30T10:45:00+08:00\","
                        + "\"reminder_mode\":\"due\",\"reminder_lead_minutes\":30}"));
        long id = created.get("id").asLong();
        assertEquals(List.of(id), dueIds("2026-12-30T10:15:00"));
        assertEquals(200, api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null).status());
        assertEquals(List.of(), dueIds("2026-12-30T10:16:00"));

        // Re-sending the same policy is a no-op for scheduling and must not resurrect the alarm.
        JsonNode same = todo(patch(
                id, "{\"reminder_mode\":\"due\",\"reminder_lead_minutes\":30}"));
        assertEquals("2026-12-30T10:15:00.000+08:00", same.get("reminder_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T10:16:00"));

        // Explicit null clears the custom lead to the default, which IS a real schedule change.
        JsonNode defaultLead = todo(patch(id, "{\"reminder_mode\":\"due\",\"reminder_lead_minutes\":null}"));
        assertEquals(15, defaultLead.get("reminder_lead_minutes").asInt());
        assertEquals("2026-12-30T10:30:00.000+08:00", defaultLead.get("reminder_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T10:16:00"));
        assertEquals(List.of(id), dueIds("2026-12-30T10:30:00"));
        assertEquals(200, api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null).status());

        // Switching modes with an explicit null for the obsolete field is schema-valid and accepted.
        CLOCK.setInstant(OffsetDateTime.parse("2026-12-30T10:31:00+08:00").toInstant());
        JsonNode interval = todo(patch(id,
                "{\"due_at\":null,\"reminder_mode\":\"interval\","
                        + "\"reminder_interval_minutes\":60,\"reminder_lead_minutes\":null}"));
        assertEquals("interval", interval.get("reminder_mode").asText());
        assertEquals(60, interval.get("reminder_interval_minutes").asInt());
        assertTrue(interval.get("reminder_lead_minutes").isNull());
        assertEquals("2026-12-30T11:31:00.000+08:00", interval.get("reminder_at").asText());

        CLOCK.setInstant(OffsetDateTime.parse("2026-12-30T10:32:00+08:00").toInstant());
        JsonNode due = todo(patch(id,
                "{\"due_at\":\"2026-12-30T12:15:00+08:00\",\"reminder_mode\":\"due\","
                        + "\"reminder_lead_minutes\":30,\"reminder_interval_minutes\":null}"));
        assertEquals("due", due.get("reminder_mode").asText());
        assertEquals(30, due.get("reminder_lead_minutes").asInt());
        assertTrue(due.get("reminder_interval_minutes").isNull());
        assertEquals("2026-12-30T11:45:00.000+08:00", due.get("reminder_at").asText());

        JsonNode none = todo(patch(id,
                "{\"reminder_mode\":\"none\",\"reminder_lead_minutes\":null,"
                        + "\"reminder_interval_minutes\":null}"));
        assertEquals("none", none.get("reminder_mode").asText());
        assertTrue(none.get("reminder_at").isNull());
        assertTrue(none.get("reminder_lead_minutes").isNull());
        assertTrue(none.get("reminder_interval_minutes").isNull());
        assertEquals("2026-12-30T12:15:00.000+08:00", none.get("due_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T12:15:00"));
    }

    @Test
    void intervalSameValuePatchKeepsNextReminderAndStaleAckCannotSuppressSnooze() {
        long intervalId = todo(post(
                "{\"text\":\"预约体检\",\"reminder_mode\":\"interval\",\"reminder_interval_minutes\":120}"))
                .get("id").asLong();
        assertEquals(List.of(intervalId), dueIds("2026-12-30T12:00:00"));
        api.post("/api/todos/" + intervalId + "/reminder-ack", TOKEN, null, null);
        JsonNode advanced = onlyTodo();
        assertEquals("2026-12-30T14:00:00.000+08:00", advanced.get("reminder_at").asText());
        CLOCK.setInstant(OffsetDateTime.parse("2026-12-30T12:01:00+08:00").toInstant());
        JsonNode same = todo(patch(
                intervalId, "{\"reminder_mode\":\"interval\",\"reminder_interval_minutes\":120}"));
        assertEquals("2026-12-30T14:00:00.000+08:00", same.get("reminder_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T12:01:00"));

        // A late ack from the previous notification must not mark a snoozed due alarm as sent.
        CLOCK.setInstant(BASE);
        long dueId = todo(post(
                "{\"text\":\"回电话\",\"due_at\":\"2026-12-30T10:45:00+08:00\","
                        + "\"reminder_mode\":\"due\",\"reminder_lead_minutes\":15}")).get("id").asLong();
        assertEquals(List.of(dueId), dueIds("2026-12-30T10:30:00"));
        JsonNode snoozed = todo(patch(dueId, "{\"reminder_snooze_minutes\":10}"));
        assertEquals("2026-12-30T10:40:00.000+08:00", snoozed.get("reminder_at").asText());
        CLOCK.setInstant(OffsetDateTime.parse("2026-12-30T10:31:00+08:00").toInstant());
        assertEquals(200, api.post("/api/todos/" + dueId + "/reminder-ack", TOKEN, null, null).status());
        assertEquals("2026-12-30T10:40:00.000+08:00", todoById(dueId).get("reminder_at").asText());
        assertEquals(List.of(), dueIds("2026-12-30T10:39:00"));
        assertEquals(List.of(dueId), dueIds("2026-12-30T10:40:00"));
    }

    @Test
    void staleNonScheduleUpdateCannotOverwriteAnIntervalAdvance() {
        long id = todo(post(
                "{\"text\":\"预约体检\",\"reminder_mode\":\"interval\",\"reminder_interval_minutes\":120}"))
                .get("id").asLong();
        assertEquals(List.of(id), dueIds("2026-12-30T12:00:00"));
        api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null);
        TodoRepository.TodoRow advanced = todoRepository.findRowById(id).orElseThrow();
        assertEquals("2026-12-30T14:00:00.000+08:00", advanced.reminderAt());
        assertEquals("2026-12-30T12:00:00.000+08:00", advanced.reminderSentAt());

        // Simulate a text-only PATCH that read the row before the acknowledgement advanced it.
        todoRepository.update(id, "预约体检（改）", false, advanced.dueDate(), advanced.dueAt(),
                "2026-12-30T12:00:00.000+08:00", advanced.reminderMode(),
                advanced.reminderLeadMinutes(), advanced.reminderIntervalMinutes(),
                false, "2026-12-30T12:00:30.000+08:00");
        TodoRepository.TodoRow after = todoRepository.findRowById(id).orElseThrow();
        assertEquals("预约体检（改）", after.text());
        assertEquals("2026-12-30T14:00:00.000+08:00", after.reminderAt());
        assertEquals("2026-12-30T12:00:00.000+08:00", after.reminderSentAt());
    }

    @Test
    void createTreatsExplicitNullReminderNumbersLikeOmittedDefaults() {
        JsonNode due = todo(post(
                "{\"text\":\"交报告\",\"due_at\":\"2026-12-30T10:45:00+08:00\","
                        + "\"reminder_mode\":\"due\",\"reminder_lead_minutes\":null}"));
        assertEquals("due", due.get("reminder_mode").asText());
        assertEquals(15, due.get("reminder_lead_minutes").asInt());
        assertTrue(due.get("reminder_interval_minutes").isNull());
        assertEquals("2026-12-30T10:30:00.000+08:00", due.get("reminder_at").asText());

        JsonNode interval = todo(post(
                "{\"text\":\"预约体检\",\"reminder_mode\":\"interval\",\"reminder_interval_minutes\":null}"));
        assertEquals("interval", interval.get("reminder_mode").asText());
        assertEquals(240, interval.get("reminder_interval_minutes").asInt());
        assertTrue(interval.get("reminder_lead_minutes").isNull());
        assertEquals("2026-12-30T14:00:00.000+08:00", interval.get("reminder_at").asText());

        JsonNode plain = todo(post("{\"text\":\"无定时待办\",\"reminder_interval_minutes\":null}"));
        assertEquals("none", plain.get("reminder_mode").asText());
        assertTrue(plain.get("reminder_at").isNull());
        assertTrue(plain.get("reminder_lead_minutes").isNull());
        assertTrue(plain.get("reminder_interval_minutes").isNull());
    }
}
