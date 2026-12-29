package com.team.briefing.config;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Path;
import org.junit.jupiter.api.Test;

class BriefingPropertiesTest {

    @Test
    void defaultsToOfflineMode() {
        assertTrue(new BriefingProperties().isOffline());
    }

    @Test
    void blankDataDirResolvesToAppDataBriefingCard() {
        BriefingProperties properties = new BriefingProperties();
        Path expected;
        String appData = System.getenv("APPDATA");
        if (appData != null && !appData.isBlank()) {
            expected = Path.of(appData, "briefing-card").toAbsolutePath().normalize();
        } else {
            expected = Path.of(System.getProperty("user.home", "."), ".briefing-card").toAbsolutePath().normalize();
        }
        assertEquals(expected, properties.resolveDataDir());
        assertEquals(expected.resolve("data.db"), properties.resolveDbFile());
    }

    @Test
    void explicitDataDirOverridesDefault() {
        BriefingProperties properties = new BriefingProperties();
        properties.setDataDir("build/tmp/custom-briefing-data");
        Path expected = Path.of("build/tmp/custom-briefing-data").toAbsolutePath().normalize();
        assertEquals(expected, properties.resolveDataDir());
        assertEquals(expected.resolve("data.db"), properties.resolveDbFile());
    }
}
