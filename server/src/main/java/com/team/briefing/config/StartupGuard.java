package com.team.briefing.config;

import org.springframework.stereotype.Component;

/**
 * Fails startup when the application is configured with unsupported modes.
 * Version 8.2 implements the offline loop only.
 */
@Component
public class StartupGuard {

    public StartupGuard(BriefingProperties properties) {
        if (!properties.isOffline()) {
            throw new IllegalStateException("当前版本仅实现离线模式，briefing.offline 必须为 true");
        }
    }
}
