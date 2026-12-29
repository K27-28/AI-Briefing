package com.team.briefing.service;

import com.team.briefing.config.BriefingProperties;
import com.team.briefing.domain.BriefingSnapshot;
import java.time.Instant;
import org.springframework.stereotype.Component;

/**
 * Single {@link ManualBriefingGenerator} used by {@code GenerationService}. Chooses the
 * fixture-based offline generator when {@code briefing.offline=true} (default) and the
 * online weather + RSS collector pipeline when {@code briefing.offline=false}.
 */
@Component
public class BriefingGeneratorRouter implements ManualBriefingGenerator {

    private final BriefingProperties properties;
    private final OfflineFixtureStore offlineGenerator;
    private final OnlineBriefingGenerator onlineGenerator;

    public BriefingGeneratorRouter(BriefingProperties properties, OfflineFixtureStore offlineGenerator,
            OnlineBriefingGenerator onlineGenerator) {
        this.properties = properties;
        this.offlineGenerator = offlineGenerator;
        this.onlineGenerator = onlineGenerator;
    }

    @Override
    public BriefingSnapshot generate(Instant now) {
        return properties.isOffline() ? offlineGenerator.generate(now) : onlineGenerator.generate(now);
    }
}
