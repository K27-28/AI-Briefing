package com.team.briefing.personalize;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.team.briefing.config.BriefingProperties;
import com.team.briefing.pipeline.PipelineCandidate;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PersonalizationServiceTest {

    @TempDir
    Path tempDir;

    private PersonalizationService service() {
        BriefingProperties properties = new BriefingProperties();
        properties.setDataDir(tempDir.toString());
        return new PersonalizationService(properties, new TopicClassifier(), new ObjectMapper());
    }

    private static PipelineCandidate candidate(String title, String summary, String source) {
        return new PipelineCandidate(title, summary, source, "https://example.com/" + Math.abs(title.hashCode()),
                "2026-12-30T08:00:00+08:00");
    }

    private static List<String> titles(List<PipelineCandidate> candidates) {
        return candidates.stream().map(PipelineCandidate::title).toList();
    }

    private void writePreferences(String topics) throws Exception {
        Files.writeString(tempDir.resolve("preferences.json"),
                "{\"version\":1,\"onboarded\":true,\"topics\":" + topics + "}", StandardCharsets.UTF_8);
    }

    private void writePreferences(String topics, String clickPersonalizationJson) throws Exception {
        Files.writeString(tempDir.resolve("preferences.json"),
                "{\"version\":1,\"onboarded\":true,\"topics\":" + topics
                        + ",\"click_personalization\":" + clickPersonalizationJson + "}",
                StandardCharsets.UTF_8);
    }

    private void appendClick(String title, String summary, String source) throws Exception {
        String line = "{"
                + "\"at\":\"2026-12-30T00:00:00.000Z\","
                + "\"title\":\"" + title + "\","
                + "\"summary\":\"" + summary + "\","
                + "\"source\":\"" + source + "\"}"
                + "\n";
        Files.writeString(tempDir.resolve("interactions.jsonl"), line, StandardCharsets.UTF_8,
                java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
    }

    @Test
    void preservesOriginalOrderWithoutLocalSignals() {
        List<PipelineCandidate> candidates = List.of(
                candidate("Generic finance update", "A plain summary", "Finance"),
                candidate("Generic AI update", "Another plain summary", "Hacker News"));
        assertEquals(titles(candidates), titles(service().rank(candidates)));
    }

    @Test
    void selectedTopicsPutMatchingCandidatesFirst() throws Exception {
        writePreferences("[\"ai\"]");
        List<PipelineCandidate> candidates = List.of(
                candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"),
                candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"),
                candidate("新款手机搭载自研芯片", "电池与传感器", "TechCrunch"));

        assertEquals(List.of("OpenAI 发布新大模型", "股票与基金投资观察", "新款手机搭载自研芯片"),
                titles(service().rank(candidates)));
    }

    @Test
    void clickFrequencyCanFurtherChangeTheRanking() throws Exception {
        writePreferences("[\"ai\"]");
        for (int i = 0; i < 4; i++) {
            appendClick("股票与基金投资观察", "市场关注财报和利率", "Other");
        }
        List<PipelineCandidate> candidates = List.of(
                candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"),
                candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"));

        assertEquals(List.of("股票与基金投资观察", "OpenAI 发布新大模型"), titles(service().rank(candidates)));
    }

    @Test
    void sourceClicksBoostTheClickedSource() throws Exception {
        for (int i = 0; i < 5; i++) {
            appendClick("Generic update", "A plain summary", "Hacker News");
        }
        List<PipelineCandidate> candidates = List.of(
                candidate("Generic update", "A plain summary", "Other"),
                candidate("Generic update two", "A plain summary", "Hacker News"));

        List<PipelineCandidate> ranked = service().rank(candidates);
        assertEquals("Hacker News", ranked.get(0).source());
    }

    @Test
    void explicitClickPersonalizationTrueKeepsClickBonus() throws Exception {
        writePreferences("[\"ai\"]", "true");
        for (int i = 0; i < 4; i++) {
            appendClick("股票与基金投资观察", "市场关注财报和利率", "Other");
        }
        List<PipelineCandidate> candidates = List.of(
                candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"),
                candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"));

        assertEquals(List.of("股票与基金投资观察", "OpenAI 发布新大模型"), titles(service().rank(candidates)));
    }

    @Test
    void disabledClickPersonalizationIgnoresTopicAndSourceClicks() throws Exception {
        writePreferences("[\"ai\"]", "false");
        for (int i = 0; i < 6; i++) {
            appendClick("股票与基金投资观察", "市场关注财报和利率", "Finance");
        }
        appendClick("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News");
        List<PipelineCandidate> candidates = List.of(
                candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"),
                candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"));

        // 话题权重仍然生效（AI 优先），点击带来的主题与来源加分被忽略。
        assertEquals(List.of("OpenAI 发布新大模型", "股票与基金投资观察"), titles(service().rank(candidates)));
    }

    @Test
    void disabledClickPersonalizationWithoutTopicsKeepsOriginalOrder() throws Exception {
        writePreferences("[]", "false");
        for (int i = 0; i < 10; i++) {
            appendClick("Generic update", "A plain summary", "Hacker News");
        }
        List<PipelineCandidate> candidates = List.of(
                candidate("Generic update", "A plain summary", "Other"),
                candidate("Generic update two", "A plain summary", "Hacker News"));

        assertEquals(titles(candidates), titles(service().rank(candidates)));
    }

    @Test
    void disabledClickPersonalizationIgnoresNewlyAppendedClicks() throws Exception {
        writePreferences("[\"ai\"]", "false");
        List<PipelineCandidate> candidates = List.of(
                candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"),
                candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"));
        PersonalizationService service = service();

        List<String> beforeClicks = titles(service.rank(candidates));
        for (int i = 0; i < 8; i++) {
            appendClick("股票与基金投资观察", "市场关注财报和利率", "Finance");
        }
        List<String> afterClicks = titles(service.rank(candidates));

        assertEquals(List.of("OpenAI 发布新大模型", "股票与基金投资观察"), beforeClicks);
        assertEquals(beforeClicks, afterClicks);
    }

    @Test
    void nonBooleanClickPersonalizationFallsBackToEnabled() throws Exception {
        for (String value : List.of("\"false\"", "0", "null", "[]", "{}")) {
            Files.deleteIfExists(tempDir.resolve("interactions.jsonl"));
            writePreferences("[\"ai\"]", value);
            for (int i = 0; i < 4; i++) {
                appendClick("股票与基金投资观察", "市场关注财报和利率", "Other");
            }
            List<PipelineCandidate> candidates = List.of(
                    candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"),
                    candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"));

            assertEquals(List.of("股票与基金投资观察", "OpenAI 发布新大模型"), titles(service().rank(candidates)),
                    "click_personalization=" + value);
        }
    }

    @Test
    void damagedPreferencesFallBackToClickPersonalizationEnabled() throws Exception {
        Files.writeString(tempDir.resolve("preferences.json"), "{broken", StandardCharsets.UTF_8);
        for (int i = 0; i < 4; i++) {
            appendClick("股票与基金投资观察", "市场关注财报和利率", "Other");
        }
        List<PipelineCandidate> candidates = List.of(
                candidate("OpenAI 发布新大模型", "AI 智能体与多模态", "Hacker News"),
                candidate("股票与基金投资观察", "市场关注财报和利率", "Finance"));

        assertEquals(List.of("股票与基金投资观察", "OpenAI 发布新大模型"), titles(service().rank(candidates)));
    }

    @Test
    void ignoresPreferencesUntilOnboardingIsComplete() throws Exception {
        Files.writeString(tempDir.resolve("preferences.json"),
                "{\"version\":1,\"onboarded\":false,\"topics\":[\"ai\"]}", StandardCharsets.UTF_8);
        List<PipelineCandidate> candidates = List.of(
                candidate("股票与基金投资观察", "财报和利率", "Finance"),
                candidate("OpenAI 发布新大模型", "AI 智能体", "Hacker News"));
        assertEquals(titles(candidates), titles(service().rank(candidates)));
    }

    @Test
    void malformedLocalFilesDoNotBlockGeneration() throws Exception {
        Files.writeString(tempDir.resolve("preferences.json"), "{broken", StandardCharsets.UTF_8);
        Files.writeString(tempDir.resolve("interactions.jsonl"), "{broken\n", StandardCharsets.UTF_8);
        List<PipelineCandidate> candidates = List.of(candidate("Generic update", "Plain", "News"));
        assertEquals(titles(candidates), titles(service().rank(candidates)));
    }

    @Test
    void handlesNullAndEmptyCandidates() {
        assertTrue(service().rank(null).isEmpty());
        assertTrue(service().rank(List.of()).isEmpty());
    }
}
