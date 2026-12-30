package com.team.briefing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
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
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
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

/**
 * End-to-end tests for timed todos and due reminders: due_at normalization, derived
 * due_date, reminder_at computation (default 15 minutes), PATCH semantics, due-reminder
 * filtering/ordering, acknowledgement idempotency and validation/error envelopes.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@Import(TimedTodoIntegrationTest.ClockConfig.class)
class TimedTodoIntegrationTest {

    private static final String TOKEN =
            "8888888888888888888888888888888888888888888888888888888888888888";
    private static final Path DATA_DIR = ContractFixtures.createTempDir("briefing-timed-todo-");
    private static final Path LOGS_DIR = ContractFixtures.createTempDir("briefing-timed-todo-logs-");
    /** 2026-12-30 10:00:00 Asia/Shanghai. */
    private static final Instant BASE = OffsetDateTime.parse("2026-12-30T10:00:00+08:00").toInstant();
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
    private TestApiClient api;

    @Autowired
    private JdbcTemplate jdbc;
    @Autowired
    private TodoRepository todoRepository;

    @BeforeEach
    void reset() {
        CLOCK.setInstant(BASE);
        api = new TestApiClient(port);
        jdbc.update("DELETE FROM todos");
    }

    // ------------------------------------------------------------------ helpers

    private static Instant shanghai(String localDateTime) {
        return OffsetDateTime.parse(localDateTime + "+08:00").toInstant();
    }

    private Response postTodo(String json) {
        return api.postJson("/api/todos", TOKEN, json);
    }

    private Response patchTodo(long id, String json) {
        return api.patchJson("/api/todos/" + id, TOKEN, json);
    }

    private Response ack(long id) {
        return api.post("/api/todos/" + id + "/reminder-ack", TOKEN, null, null);
    }

    private JsonNode dueReminders() {
        Response response = api.get("/api/todos/reminders/due", TOKEN);
        assertEquals(200, response.status(), "body: " + response.body());
        JsonNode body = response.json();
        ContractFixtures.assertValid("todoListResponse", body);
        assertTrue(body.get("error").isNull());
        return body.get("data");
    }

    private static List<Long> ids(JsonNode array) {
        List<Long> ids = new ArrayList<>();
        for (JsonNode item : array) {
            ids.add(item.get("id").asLong());
        }
        return ids;
    }

    private void assertErrorEnvelope(Response response, int status, String code) {
        assertEquals(status, response.status(), "body: " + response.body());
        assertTrue(response.contentType().startsWith("application/json"), response.contentType());
        JsonNode body = response.json();
        ContractFixtures.assertValid("errorResponse", body);
        assertTrue(body.get("data").isNull());
        assertEquals(code, body.get("error").get("code").asText());
        assertFalse(body.get("error").get("message").asText().isBlank());
    }

    private long createTimed(String text, String dueAt) {
        Response response = postTodo("{\"text\":\"" + text + "\",\"due_at\":\"" + dueAt + "\"}");
        assertEquals(201, response.status(), "body: " + response.body());
        ContractFixtures.assertValid("todoResponse", response.json());
        return response.json().get("data").get("id").asLong();
    }

    // ------------------------------------------------------------------ tests

    @Test
    void timedTodoContractFixturesAreSchemaValid() {
        JsonNode timed = ContractFixtures.fixture("todo.timed.json");
        ContractFixtures.assertValid("todoResponse", timed);
        assertEquals("2026-12-30T10:30:00+08:00", timed.get("data").get("due_at").asText());
        assertEquals("2026-12-30", timed.get("data").get("due_date").asText());
        assertEquals("2026-12-30T10:15:00+08:00", timed.get("data").get("reminder_at").asText());

        JsonNode due = ContractFixtures.fixture("reminders.due.json");
        ContractFixtures.assertValid("todoListResponse", due);
        assertTrue(due.get("data").size() >= 1);
        for (JsonNode todo : due.get("data")) {
            assertFalse(todo.get("done").asBoolean());
            assertFalse(todo.get("due_at").isNull());
            assertFalse(todo.get("reminder_at").isNull());
        }

        JsonNode ack = ContractFixtures.fixture("reminder.ack.json");
        ContractFixtures.assertValid("reminderAckResponse", ack);
        assertEquals(1, ack.get("schema_version").asInt());
        assertEquals(4, ack.get("data").get("id").asInt());
        assertTrue(ack.get("data").get("acknowledged").asBoolean());
        assertTrue(ack.get("error").isNull());

        // Legacy fixtures now carry nullable due_at / reminder_at.
        for (String name : new String[] {"todos.list.json", "todo.created.json", "todo.updated.json"}) {
            JsonNode fixture = ContractFixtures.fixture(name);
            ContractFixtures.assertValid(name.equals("todos.list.json") ? "todoListResponse" : "todoResponse",
                    fixture);
            JsonNode items = fixture.get("data").isArray() ? fixture.get("data") : null;
            if (items != null) {
                for (JsonNode item : items) {
                    assertTrue(item.has("due_at"));
                    assertTrue(item.get("due_at").isNull());
                    assertTrue(item.has("reminder_at"));
                    assertTrue(item.get("reminder_at").isNull());
                }
            } else {
                assertTrue(fixture.get("data").has("due_at"));
                assertTrue(fixture.get("data").get("due_at").isNull());
                assertTrue(fixture.get("data").get("reminder_at").isNull());
            }
        }
    }

    @Test
    void createTimedTodoNormalizesFieldsAndDerivesReminder() {
        // Standard whole-second input is normalized to milliseconds and derives date + reminder.
        Response created = postTodo("{\"text\":\"  提交报告  \",\"due_at\":\"2026-12-30T10:45:00+08:00\"}");
        assertEquals(201, created.status(), "body: " + created.body());
        assertTrue(created.contentType().startsWith("application/json"));
        ContractFixtures.assertValid("todoResponse", created.json());
        JsonNode todo = created.json().get("data");
        long id = todo.get("id").asLong();
        assertEquals("提交报告", todo.get("text").asText());
        assertFalse(todo.get("done").asBoolean());
        assertEquals("2026-12-30", todo.get("due_date").asText());
        assertEquals("2026-12-30T10:45:00.000+08:00", todo.get("due_at").asText());
        assertEquals("2026-12-30T10:30:00.000+08:00", todo.get("reminder_at").asText());
        assertEquals("2026-12-30T10:00:00.000+08:00", todo.get("created_at").asText());
        assertEquals("2026-12-30T10:00:00.000+08:00", todo.get("updated_at").asText());
        assertFalse(todo.has("reminder_sent_at"), "internal reminder_sent_at must never be returned");

        // Fractional seconds are normalized; due_date uses the Asia/Shanghai date across midnight.
        Response fractional = postTodo("{\"text\":\"跨日任务\",\"due_at\":\"2026-12-31T00:10:00.5+08:00\"}");
        assertEquals(201, fractional.status(), "body: " + fractional.body());
        ContractFixtures.assertValid("todoResponse", fractional.json());
        JsonNode second = fractional.json().get("data");
        assertEquals("2026-12-31T00:10:00.500+08:00", second.get("due_at").asText());
        assertEquals("2026-12-30T23:55:00.500+08:00", second.get("reminder_at").asText());
        assertEquals("2026-12-31", second.get("due_date").asText());

        // Legacy due_date-only todo keeps old behavior: no due_at, no reminder.
        Response legacy = postTodo("{\"text\":\"旧字段待办\",\"due_date\":\"2026-12-31\"}");
        assertEquals(201, legacy.status(), "body: " + legacy.body());
        ContractFixtures.assertValid("todoResponse", legacy.json());
        JsonNode legacyTodo = legacy.json().get("data");
        assertEquals("2026-12-31", legacyTodo.get("due_date").asText());
        assertTrue(legacyTodo.get("due_at").isNull());
        assertTrue(legacyTodo.get("reminder_at").isNull());

        // No deadline at all.
        Response plain = postTodo("{\"text\":\"无截止\"}");
        assertEquals(201, plain.status());
        JsonNode plainTodo = plain.json().get("data");
        assertTrue(plainTodo.get("due_date").isNull());
        assertTrue(plainTodo.get("due_at").isNull());
        assertTrue(plainTodo.get("reminder_at").isNull());

        // due_at with explicit null on create behaves like no deadline.
        Response nullDueAt = postTodo("{\"text\":\"空截止\",\"due_at\":null}");
        assertEquals(201, nullDueAt.status(), "body: " + nullDueAt.body());
        assertTrue(nullDueAt.json().get("data").get("due_at").isNull());
        assertTrue(nullDueAt.json().get("data").get("reminder_at").isNull());

        Response list = api.get("/api/todos", TOKEN);
        assertEquals(200, list.status());
        ContractFixtures.assertValid("todoListResponse", list.json());
        assertEquals(5, list.json().get("data").size());

        // None of these reminders is due at 10:00 (earliest reminder is 10:30).
        assertTrue(dueReminders().isEmpty());
        assertTrue(id >= 1);
    }

    @Test
    void dueRemindersFilterOrderAckAndAuth() {
        // A: already due (reminder 09:50), overdue unacknowledged at 10:00.
        long idA = createTimed("A-过期未确认", "2026-12-30T10:05:00+08:00");
        // B: reminder at 10:05 (future at 10:00, due exactly at 10:05).
        long idB = createTimed("B-未来提醒", "2026-12-30T10:20:00+08:00");
        // C: done -> never returned.
        long idC = createTimed("C-已完成", "2026-12-30T10:05:00+08:00");
        assertEquals(200, patchTodo(idC, "{\"done\":true}").status());
        // D: acknowledged before its reminder time -> never returned.
        long idD = createTimed("D-已确认", "2026-12-30T10:05:00+08:00");
        assertEquals(200, ack(idD).status());
        // E: reminder 09:49 -> sorted before A.
        long idE = createTimed("E-更早提醒", "2026-12-30T10:04:00+08:00");
        // F: done now, restored later -> may reappear if never sent and due.
        long idF = createTimed("F-完成后再恢复", "2026-12-30T10:05:00+08:00");
        assertEquals(200, patchTodo(idF, "{\"done\":true}").status());
        // G: legacy due_date only -> never returned.
        Response legacy = postTodo("{\"text\":\"G-旧字段\",\"due_date\":\"2026-12-30\"}");
        assertEquals(201, legacy.status());
        long idG = legacy.json().get("data").get("id").asLong();

        // At 10:00: only E (09:49) and A (09:50) are due; B's reminder is at 10:05.
        JsonNode dueAt1000 = dueReminders();
        assertEquals(List.of(idE, idA), ids(dueAt1000));
        for (JsonNode todo : dueAt1000) {
            assertFalse(todo.get("done").asBoolean());
            assertFalse(todo.get("due_at").isNull());
            assertFalse(todo.get("reminder_at").isNull());
            assertFalse(todo.has("reminder_sent_at"));
        }

        // At exactly 10:05: B becomes due (inclusive boundary); F is still done.
        CLOCK.setInstant(shanghai("2026-12-30T10:05:00"));
        assertEquals(List.of(idE, idA, idB), ids(dueReminders()));

        // Restoring done=false makes an unsent, already-due reminder visible again.
        assertEquals(200, patchTodo(idF, "{\"done\":false}").status());
        assertEquals(List.of(idE, idA, idF, idB), ids(dueReminders()));

        // Auth / Origin / error envelope rules also apply to the new endpoints.
        assertErrorEnvelope(api.get("/api/todos/reminders/due", null), 401, "UNAUTHORIZED");
        assertErrorEnvelope(api.getWithOrigin("/api/todos/reminders/due", TOKEN, "http://localhost:3000"),
                403, "FORBIDDEN");
        assertErrorEnvelope(api.post("/api/todos/" + idA + "/reminder-ack", null, null, null),
                401, "UNAUTHORIZED");
        assertErrorEnvelope(api.requestWithOrigin("POST", "/api/todos/" + idA + "/reminder-ack", TOKEN,
                "http://localhost:3000", null, null), 403, "FORBIDDEN");
        assertErrorEnvelope(api.post("/api/todos/abc/reminder-ack", TOKEN, null, null),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(api.post("/api/todos/0/reminder-ack", TOKEN, null, null),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(ack(999_999L), 404, "NOT_FOUND");

        // Ack A: fixed envelope shape, validated by schema and equal to fixture with this id.
        Response acked = ack(idA);
        assertEquals(200, acked.status(), "body: " + acked.body());
        ContractFixtures.assertValid("reminderAckResponse", acked.json());
        JsonNode expectedAck = ContractFixtures.parse(
                "{\"schema_version\":1,\"data\":{\"id\":" + idA + ",\"acknowledged\":true},\"error\":null}");
        assertEquals(expectedAck, acked.json());
        assertEquals(List.of(idE, idF, idB), ids(dueReminders()));

        // Repeating ack is idempotent and keeps the original sent timestamp.
        String sentAt = todoRepository.findRowById(idA).orElseThrow().reminderSentAt();
        assertNotNull(sentAt);
        Response ackedAgain = ack(idA);
        assertEquals(200, ackedAgain.status());
        assertEquals(expectedAck, ackedAgain.json());
        assertEquals(sentAt, todoRepository.findRowById(idA).orElseThrow().reminderSentAt());
        assertEquals(List.of(idE, idF, idB), ids(dueReminders()));
        assertTrue(ids(dueReminders()).stream().noneMatch(id -> id == idC || id == idD || id == idG));

        // Deleting a pending reminder removes it from due list and ack returns 404.
        assertEquals(200, api.delete("/api/todos/" + idE, TOKEN).status());
        assertEquals(List.of(idF, idB), ids(dueReminders()));
        assertErrorEnvelope(ack(idE), 404, "NOT_FOUND");
    }

    @Test
    void patchDueAtResetsReminder_unchangedPatchKeepsState_andClearingClearsRelatedFields() {
        long id = createTimed("提醒重置测试", "2026-12-30T10:20:00+08:00");
        JsonNode created = api.get("/api/todos", TOKEN).json().get("data").get(0);
        assertEquals("2026-12-30T10:20:00.000+08:00", created.get("due_at").asText());
        assertEquals("2026-12-30T10:05:00.000+08:00", created.get("reminder_at").asText());
        assertNull(todoRepository.findRowById(id).orElseThrow().reminderSentAt());

        // At 10:05 the reminder becomes due; ack it.
        CLOCK.setInstant(shanghai("2026-12-30T10:05:00"));
        assertEquals(List.of(id), ids(dueReminders()));
        assertEquals(200, ack(id).status());
        assertTrue(dueReminders().isEmpty());

        // PATCH text only: due_at/reminder_at unchanged, sent marker not reset.
        CLOCK.setInstant(shanghai("2026-12-30T10:06:00"));
        Response patchedText = patchTodo(id, "{\"text\":\"只改文字\"}");
        assertEquals(200, patchedText.status(), "body: " + patchedText.body());
        ContractFixtures.assertValid("todoResponse", patchedText.json());
        JsonNode textPatched = patchedText.json().get("data");
        assertEquals("只改文字", textPatched.get("text").asText());
        assertEquals("2026-12-30T10:20:00.000+08:00", textPatched.get("due_at").asText());
        assertEquals("2026-12-30T10:05:00.000+08:00", textPatched.get("reminder_at").asText());
        assertEquals("2026-12-30T10:05:00.000+08:00",
                todoRepository.findRowById(id).orElseThrow().reminderSentAt());
        assertTrue(dueReminders().isEmpty());

        // Toggling done does not reset the sent marker either.
        assertEquals(200, patchTodo(id, "{\"done\":true}").status());
        assertEquals(200, patchTodo(id, "{\"done\":false}").status());
        assertTrue(dueReminders().isEmpty());
        assertEquals("2026-12-30T10:05:00.000+08:00",
                todoRepository.findRowById(id).orElseThrow().reminderSentAt());

        // Changing due_at to a new future value recomputes reminder_at and resets sent marker.
        Response changed = patchTodo(id, "{\"due_at\":\"2026-12-30T10:25:00+08:00\"}");
        assertEquals(200, changed.status(), "body: " + changed.body());
        JsonNode changedTodo = changed.json().get("data");
        assertEquals("2026-12-30T10:25:00.000+08:00", changedTodo.get("due_at").asText());
        assertEquals("2026-12-30T10:10:00.000+08:00", changedTodo.get("reminder_at").asText());
        assertEquals("2026-12-30", changedTodo.get("due_date").asText());
        assertNull(todoRepository.findRowById(id).orElseThrow().reminderSentAt());
        assertTrue(dueReminders().isEmpty(), "new reminder_at 10:10 is still in the future");

        // At 10:10 the rescheduled reminder is due and can be acknowledged again.
        CLOCK.setInstant(shanghai("2026-12-30T10:10:00"));
        assertEquals(List.of(id), ids(dueReminders()));
        assertEquals(200, ack(id).status());
        assertTrue(dueReminders().isEmpty());

        // At 10:30 the due_at is already in the past; submitting the SAME due_at is allowed
        // (unchanged existing value) and does not reset the sent marker.
        CLOCK.setInstant(shanghai("2026-12-30T10:30:00"));
        String sentAfterSecondAck = todoRepository.findRowById(id).orElseThrow().reminderSentAt();
        assertNotNull(sentAfterSecondAck);
        Response sameDueAt = patchTodo(id,
                "{\"due_at\":\"2026-12-30T10:25:00+08:00\",\"text\":\"保留过去截止\"}");
        assertEquals(200, sameDueAt.status(), "body: " + sameDueAt.body());
        JsonNode keptPast = sameDueAt.json().get("data");
        assertEquals("保留过去截止", keptPast.get("text").asText());
        assertEquals("2026-12-30T10:25:00.000+08:00", keptPast.get("due_at").asText());
        assertEquals("2026-12-30T10:10:00.000+08:00", keptPast.get("reminder_at").asText());
        assertEquals(sentAfterSecondAck, todoRepository.findRowById(id).orElseThrow().reminderSentAt());
        assertTrue(dueReminders().isEmpty(), "already acknowledged reminder stays hidden");

        // Clearing due_at clears due_date/reminder_at and the sent marker.
        Response cleared = patchTodo(id, "{\"due_at\":null}");
        assertEquals(200, cleared.status(), "body: " + cleared.body());
        JsonNode clearedTodo = cleared.json().get("data");
        assertTrue(clearedTodo.get("due_at").isNull());
        assertTrue(clearedTodo.get("reminder_at").isNull());
        assertTrue(clearedTodo.get("due_date").isNull());
        assertNull(todoRepository.findRowById(id).orElseThrow().reminderSentAt());
        assertTrue(dueReminders().isEmpty());

        // Repeating the clear is harmless; legacy due_date can still be used afterwards.
        Response clearedAgain = patchTodo(id, "{\"due_at\":null}");
        assertEquals(200, clearedAgain.status());
        assertTrue(clearedAgain.json().get("data").get("due_at").isNull());
        Response legacySet = patchTodo(id, "{\"due_date\":\"2026-12-31\"}");
        assertEquals(200, legacySet.status());
        assertEquals("2026-12-31", legacySet.json().get("data").get("due_date").asText());
        assertTrue(legacySet.json().get("data").get("due_at").isNull());
        assertTrue(legacySet.json().get("data").get("reminder_at").isNull());
        Response legacyClear = patchTodo(id, "{\"due_date\":null}");
        assertEquals(200, legacyClear.status());
        assertTrue(legacyClear.json().get("data").get("due_date").isNull());

        // Setting due_at on a legacy todo derives due_date and a reminder again.
        CLOCK.setInstant(shanghai("2026-12-30T10:31:00"));
        Response timedAgain = patchTodo(id, "{\"due_at\":\"2026-12-30T11:00:00+08:00\"}");
        assertEquals(200, timedAgain.status(), "body: " + timedAgain.body());
        JsonNode again = timedAgain.json().get("data");
        assertEquals("2026-12-30", again.get("due_date").asText());
        assertEquals("2026-12-30T11:00:00.000+08:00", again.get("due_at").asText());
        assertEquals("2026-12-30T10:45:00.000+08:00", again.get("reminder_at").asText());
        assertNull(todoRepository.findRowById(id).orElseThrow().reminderSentAt());
    }

    @Test
    void validationRejectsInvalidDueAtCoexistencePastTimesAndUnknownFields() {
        // --- POST validation ---
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_date\":\"2026-12-30\","
                + "\"due_at\":\"2026-12-30T11:00:00+08:00\"}"), 400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_date\":null,\"due_at\":null}"),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-12-30T10:00:00+08:00\"}"),
                400, "INVALID_REQUEST"); // equal to now is not later
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-12-30T09:59:59+08:00\"}"),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-12-30T11:00:00Z\"}"),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-12-30T11:00:00+00:00\"}"),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-12-30\"}"),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-02-30T11:00:00+08:00\"}"),
                400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":123}"), 400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"\"}"), 400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"due_at\":\"2026-12-30T11:00:00+08:00\","
                + "\"reminder_at\":\"2026-12-30T10:45:00+08:00\"}"), 400, "INVALID_REQUEST");
        assertErrorEnvelope(postTodo("{\"text\":\"x\",\"reminder_sent_at\":null}"),
                400, "INVALID_REQUEST");
        assertTrue(api.get("/api/todos", TOKEN).json().get("data").isEmpty(),
                "rejected creates must not insert rows");

        // --- PATCH validation on an existing timed todo ---
        long id = createTimed("合法限时待办", "2026-12-30T10:30:00+08:00");
        JsonNode original = api.get("/api/todos", TOKEN).json().get("data").get(0);
        for (String badPatch : new String[] {
                "{}",
                "{\"due_at\":\"2026-12-30T09:00:00+08:00\"}",
                "{\"due_at\":\"2026-12-30T10:00:00+08:00\"}",
                "{\"due_at\":\"2026-12-30T10:30:00Z\"}",
                "{\"due_at\":\"2026-12-30T10:30:00+00:00\"}",
                "{\"due_at\":\"2026-12-30\"}",
                "{\"due_at\":20261230}",
                "{\"due_date\":\"2026-12-31\",\"due_at\":\"2026-12-30T11:00:00+08:00\"}",
                "{\"due_date\":null,\"due_at\":null}",
                "{\"reminder_at\":\"2026-12-30T10:00:00+08:00\"}",
                "{\"reminder_sent_at\":\"2026-12-30T10:00:00+08:00\"}",
                "{\"text\":\"ok\",\"due_at\":\"2026-12-30T11:00:00+08:00\",\"extra\":1}"}) {
            assertErrorEnvelope(patchTodo(id, badPatch), 400, "INVALID_REQUEST");
        }
        // No rejected patch partially applies; the todo is unchanged.
        assertEquals(original, api.get("/api/todos", TOKEN).json().get("data").get(0));

        // Same normalized due_at at a later time is accepted and not reset.
        CLOCK.setInstant(shanghai("2026-12-30T10:31:00"));
        Response same = patchTodo(id, "{\"due_at\":\"2026-12-30T10:30:00+08:00\",\"text\":\"同值保留\"}");
        assertEquals(200, same.status(), "body: " + same.body());
        assertEquals("同值保留", same.json().get("data").get("text").asText());
        assertEquals("2026-12-30T10:30:00.000+08:00", same.json().get("data").get("due_at").asText());

        // A NEW due_at in the past is rejected.
        assertErrorEnvelope(patchTodo(id, "{\"due_at\":\"2026-12-30T10:30:30+08:00\"}"),
                400, "INVALID_REQUEST");
        // A future due_at is accepted and reschedules.
        Response future = patchTodo(id, "{\"due_at\":\"2026-12-30T11:30:00+08:00\"}");
        assertEquals(200, future.status(), "body: " + future.body());
        assertEquals("2026-12-30T11:30:00.000+08:00", future.json().get("data").get("due_at").asText());
        assertEquals("2026-12-30T11:15:00.000+08:00", future.json().get("data").get("reminder_at").asText());

        // Unknown id with valid body still yields 404; invalid path ids yield 400.
        assertErrorEnvelope(patchTodo(999_999L, "{\"due_at\":\"2026-12-30T12:00:00+08:00\"}"),
                404, "NOT_FOUND");
        assertErrorEnvelope(api.patchJson("/api/todos/abc", TOKEN,
                "{\"due_at\":\"2026-12-30T12:00:00+08:00\"}"), 400, "INVALID_REQUEST");
    }
}
