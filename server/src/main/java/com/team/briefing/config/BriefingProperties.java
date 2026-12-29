package com.team.briefing.config;

import java.nio.file.Path;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Runtime configuration bound from {@code briefing.*}.
 *
 * <p>{@code dataDir} and {@code fixturesDir} are populated from {@code BRIEFING_DATA_DIR} /
 * {@code BRIEFING_FIXTURES_DIR} in {@code application.yml}; blank values fall back to the
 * defaults below.</p>
 */
@ConfigurationProperties(prefix = "briefing")
public class BriefingProperties {

    private String dataDir = "";
    private String fixturesDir = "";
    private boolean offline = true;

    /**
     * Data directory holding {@code data.db}. Empty means {@code %APPDATA%/briefing-card}
     * on Windows, or {@code ~/.briefing-card} when APPDATA is unavailable.
     */
    public Path resolveDataDir() {
        String raw = dataDir;
        if (raw == null || raw.isBlank()) {
            String appData = System.getenv("APPDATA");
            if (appData != null && !appData.isBlank()) {
                raw = Path.of(appData, "briefing-card").toString();
            } else {
                raw = Path.of(System.getProperty("user.home", "."), ".briefing-card").toString();
            }
        }
        return Path.of(raw).toAbsolutePath().normalize();
    }

    public Path resolveDbFile() {
        return resolveDataDir().resolve("data.db");
    }

    public String getDataDir() {
        return dataDir;
    }

    public void setDataDir(String dataDir) {
        this.dataDir = dataDir;
    }

    public String getFixturesDir() {
        return fixturesDir;
    }

    public void setFixturesDir(String fixturesDir) {
        this.fixturesDir = fixturesDir;
    }

    public boolean isOffline() {
        return offline;
    }

    public void setOffline(boolean offline) {
        this.offline = offline;
    }
}
