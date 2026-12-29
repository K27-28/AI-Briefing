package com.team.briefing.pipeline;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class TitleSimilarityTest {

    @Test
    void normalizeKeepsLettersAndDigitsOnly() {
        assertEquals("openai发布gpt5", TitleSimilarity.normalize("OpenAI 发布 GPT-5！"));
        assertEquals("openai发布gpt5", TitleSimilarity.normalize("  OpenAI　发布　ＧＰＴ-５  "));
        assertEquals("", TitleSimilarity.normalize("!!! ---"));
        assertEquals("", TitleSimilarity.normalize(null));
    }

    @Test
    void detectsSimilarTitlesAcrossFormattingAndSiteSuffixes() {
        assertTrue(TitleSimilarity.isSimilar(
                "OpenAI releases new GPT model for developers",
                "OpenAI releases new GPT model for developers | TechCrunch"));
        assertTrue(TitleSimilarity.isSimilar(
                "OpenAI releases new GPT model for developers",
                "openai releases new gpt model for developers!"));
        assertTrue(TitleSimilarity.isSimilar(
                "示例项目发布离线优先的桌面笔记工具",
                "示例项目发布离线优先的桌面笔记工具 - 少数派"));
        assertTrue(TitleSimilarity.isSimilar("Breaking AI news", "Breaking AI news"));
    }

    @Test
    void unrelatedOrEmptyTitlesAreNotSimilar() {
        assertFalse(TitleSimilarity.isSimilar(
                "示例项目发布离线优先的桌面笔记工具",
                "研究团队公开轻量级摘要模型评测结果"));
        assertFalse(TitleSimilarity.isSimilar(
                "OpenAI releases new GPT model for developers",
                "Local weather forecast for Chengdu this weekend"));
        assertFalse(TitleSimilarity.isSimilar("A", "B"));
        assertFalse(TitleSimilarity.isSimilar("", "anything"));
        assertFalse(TitleSimilarity.isSimilar(null, "anything"));
    }
}
