package com.team.briefing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.team.briefing.service.TimeService;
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

/**
 * Verifies the configurable reminder lead time: BRIEFING_TODO_REMINDER_LEAD_MINUTES=30 is
 * resolved through application.yml into briefing.todo.reminder-lead-minutes.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@Import(TimedTodoLeadMinutesIntegrationTest.ClockConfig.class)
class TimedTodoLeadMinutesIntegrationTest {

    private static final String TOKEN =
            "9999999999999999999999999999999999999999999999999999999999999999";
    private static final Path DATA_DIR = ContractFixtures.createTempDir("briefing-timed-lead-");
    private static final Path LOGS_DIR = ContractFixtures.createTempDir("briefing-timed-lead-logs-");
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
        // Resolved through application.yml's ${BRIEFING_TODO_REMINDER_LEAD_MINUTES:15}.
        registry.add("BRIEFING_TODO_REMINDER_LEAD_MINUTES", () -> "30");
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

    @BeforeEach
    void reset() {
        CLOCK.setInstant(BASE);
        api = new TestApiClient(port);
        jdbc.update("DELETE FROM todos");
    }

    @Test
    void configuredLeadMinutesFromEnvironmentIsApplied() {
        Response created = api.postJson("/api/todos", TOKEN,
                "{\"text\":\"30分钟提前量\",\"due_at\":\"2026-12-30T10:45:00+08:00\"}");
        assertEquals(201, created.status(), "body: " + created.body());
        ContractFixtures.assertValid("todoResponse", created.json());
        JsonNode first = created.json().get("data");
        assertEquals("2026-12-30T10:45:00.000+08:00", first.get("due_at").asText());
        assertEquals("2026-12-30T10:15:00.000+08:00", first.get("reminder_at").asText());
        assertEquals("2026-12-30", first.get("due_date").asText());
        long firstId = first.get("id").asLong();

        // With a 30 minute lead a 10:25 deadline is already due at 10:00.
        Response second = api.postJson("/api/todos", TOKEN,
                "{\"text\":\"已到提醒时间\",\"due_at\":\"2026-12-30T10:25:00+08:00\"}");
        assertEquals(201, second.status(), "body: " + second.body());
        JsonNode secondTodo = second.json().get("data");
        assertEquals("2026-12-30T09:55:00.000+08:00", secondTodo.get("reminder_at").asText());
        long secondId = secondTodo.get("id").asLong();

        Response due = api.get("/api/todos/reminders/due", TOKEN);
        assertEquals(200, due.status(), "body: " + due.body());
        ContractFixtures.assertValid("todoListResponse", due.json());
        JsonNode items = due.json().get("data");
        assertEquals(1, items.size());
        assertEquals(secondId, items.get(0).get("id").asLong());
        assertEquals(List.of(secondId), List.of(items.get(0).get("id").asLong()));
        assertFalse(items.get(0).get("id").asLong() == firstId);

        // Rescheduling the first todo also uses the configured 30 minute lead.
        Response patched = api.patchJson("/api/todos/" + firstId, TOKEN,
                "{\"due_at\":\"2026-12-30T11:00:00+08:00\"}");
        assertEquals(200, patched.status(), "body: " + patched.body());
        assertEquals("2026-12-30T10:30:00.000+08:00",
                patched.json().get("data").get("reminder_at").asText());
        assertTrue(api.get("/api/todos/reminders/due", TOKEN).json().get("data").size() == 1);
    }
}
