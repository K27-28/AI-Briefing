package com.team.briefing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.team.briefing.config.BriefingProperties;
import com.team.briefing.support.ContractFixtures;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/**
 * Verifies the default news source list and backup-source enablement resolved through
 * application.yml placeholders.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.NONE)
class NewsSourcesConfigTest {

    private static final String TOKEN =
            "8888888888888888888888888888888888888888888888888888888888888888";
    private static final Path DATA_DIR = ContractFixtures.createTempDir("briefing-news-sources-");
    private static final Path LOGS_DIR = ContractFixtures.createTempDir("briefing-news-sources-logs-");

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) {
        registry.add("briefing.offline", () -> "true");
        registry.add("briefing.scheduler.enabled", () -> "false");
        registry.add("briefing.llm.enabled", () -> "false");
        registry.add("briefing.data-dir", DATA_DIR::toString);
        registry.add("briefing.logs-dir", LOGS_DIR::toString);
        registry.add("briefing.fixtures-dir", () -> ContractFixtures.dataFixturesDir().toString());
        registry.add("BRIEFING_LOCAL_TOKEN", () -> TOKEN);
        registry.add("BRIEFING_RSS_ITHOME_ENABLED", () -> "true");
        registry.add("BRIEFING_RSS_JIEMIAN_ENABLED", () -> "true");
    }

    @AfterAll
    static void cleanup() {
        ContractFixtures.deleteRecursively(DATA_DIR);
        ContractFixtures.deleteRecursively(LOGS_DIR);
    }

    @Autowired
    private BriefingProperties properties;

    @Test
    void defaultSourcesAndBackupSourcesBindFromApplicationYml() {
        List<BriefingProperties.RssSource> sources = properties.getCollector().getRss().getSources();
        assertEquals(8, sources.size());
        assertEquals(
                List.of(
                        "中国新闻网·要闻",
                        "中国新闻网·财经",
                        "中国新闻网·国际",
                        "中国新闻网·社会",
                        "36氪·快讯",
                        "少数派",
                        "IT之家",
                        "界面新闻"),
                sources.stream().map(BriefingProperties.RssSource::getName).toList());
        assertEquals(
                "https://www.chinanews.com.cn/rss/importnews.xml", sources.get(0).getUrl());
        assertEquals(
                "https://www.chinanews.com.cn/rss/finance.xml", sources.get(1).getUrl());
        assertEquals(
                "https://www.chinanews.com.cn/rss/world.xml", sources.get(2).getUrl());
        assertEquals(
                "https://www.chinanews.com.cn/rss/society.xml", sources.get(3).getUrl());
        assertEquals("https://www.36kr.com/feed-newsflash", sources.get(4).getUrl());
        assertEquals("https://sspai.com/feed", sources.get(5).getUrl());
        assertTrue(sources.subList(0, 6).stream().allMatch(BriefingProperties.RssSource::isEnabled));
        assertEquals("https://www.ithome.com/rss/", sources.get(6).getUrl());
        assertEquals("https://a.jiemian.com/index.php?m=article&a=rss", sources.get(7).getUrl());
        // Backup sources bind enabled=true from the env placeholders in this test context.
        assertTrue(sources.get(6).isEnabled());
        assertTrue(sources.get(7).isEnabled());
    }
}
