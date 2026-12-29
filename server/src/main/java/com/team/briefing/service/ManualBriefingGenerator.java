package com.team.briefing.service;

import com.team.briefing.domain.BriefingSnapshot;
import java.time.Instant;

/** Produces the manual refresh snapshot. Offline implementation is fixture-based. */
@FunctionalInterface
public interface ManualBriefingGenerator {

    BriefingSnapshot generate(Instant now);
}
