package com.team.briefing.service;

import com.team.briefing.collector.RssCollector;
import com.team.briefing.collector.SourceFetchResult;
import com.team.briefing.collector.WeatherCollector;
import com.team.briefing.config.BriefingProperties;
import com.team.briefing.domain.BriefingSnapshot;
import com.team.briefing.domain.SourceStatus;
import com.team.briefing.domain.Weather;
import com.team.briefing.pipeline.PipelineService;
import jakarta.annotation.PreDestroy;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * Online manual generation (8.3): collects weather/AQI and all RSS/Atom feeds concurrently,
 * runs the cleaning pipeline and returns a ready snapshot without calling any LLM.
 *
 * <p>Failure rule: only when every RSS source failed <em>and</em> weather is unavailable is
 * the generation considered failed ({@link CollectionUnavailableException}); the existing
 * old snapshot is then preserved by {@code GenerationService}. If at least one RSS source
 * succeeded (even with zero items) or weather is available, a snapshot is produced and each
 * source's status is reported truthfully.</p>
 *
 * <p>Logging is limited to counts, statuses and elapsed time; feed bodies, URLs, local
 * paths and tokens are never logged.</p>
 */
@Component
public class OnlineBriefingGenerator {

    private static final Logger log = LoggerFactory.getLogger(OnlineBriefingGenerator.class);
    private static final String NO_SOURCE_MESSAGE = "暂无可用的数据源";

    private final BriefingProperties properties;
    private final WeatherCollector weatherCollector;
    private final RssCollector rssCollector;
    private final PipelineService pipelineService;
    private final ExecutorService weatherOrchestrator;

    public OnlineBriefingGenerator(BriefingProperties properties, WeatherCollector weatherCollector,
            RssCollector rssCollector, PipelineService pipelineService) {
        this.properties = properties;
        this.weatherCollector = weatherCollector;
        this.rssCollector = rssCollector;
        this.pipelineService = pipelineService;
        this.weatherOrchestrator = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "briefing-weather-orchestrator");
            thread.setDaemon(true);
            return thread;
        });
    }

    @PreDestroy
    public void shutdown() {
        weatherOrchestrator.shutdownNow();
    }

    public BriefingSnapshot generate(Instant now) {
        long startedNanos = System.nanoTime();
        BriefingProperties.Collector config = properties.getCollector();

        // Weather (forecast + AQI) runs concurrently with all RSS sources; each side uses
        // its own executor so slow weather can never block RSS and vice versa.
        CompletableFuture<Weather> weatherFuture = CompletableFuture.supplyAsync(() -> {
            if (!config.getWeather().isEnabled()) {
                return null;
            }
            try {
                return weatherCollector.collect(now);
            } catch (RuntimeException e) {
                return null;
            }
        }, weatherOrchestrator);

        List<SourceFetchResult> fetchResults = rssCollector.collectAll(config.getRss().getSources());

        Weather weather;
        try {
            weather = weatherFuture.join();
        } catch (RuntimeException e) {
            weather = null;
        }

        boolean anyRssSuccess = fetchResults.stream().anyMatch(SourceFetchResult::success);
        if (!anyRssSuccess && weather == null) {
            log.info("Online collection finished with no usable data source: weather=unavailable rss=0/{}",
                    fetchResults.size());
            throw new CollectionUnavailableException(NO_SOURCE_MESSAGE);
        }

        BriefingSnapshot snapshot = pipelineService.buildSnapshot(now, null, fetchResults, weather);
        long elapsedMs = (System.nanoTime() - startedNanos) / 1_000_000L;

        // Observability without sensitive data: source names, statuses, counts, duration.
        StringBuilder sourceSummary = new StringBuilder();
        for (SourceStatus source : snapshot.sources()) {
            if (sourceSummary.length() > 0) {
                sourceSummary.append(", ");
            }
            sourceSummary.append(source.name())
                    .append(':').append(source.status())
                    .append('(').append(source.items() == null ? 0 : source.items()).append(')');
        }
        log.info("Online collection finished in {} ms: weather={} news={} sources=[{}]",
                elapsedMs, weather != null ? "ok" : "unavailable", snapshot.news().size(), sourceSummary);
        return snapshot;
    }
}
