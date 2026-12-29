package com.team.briefing.collector;

import com.team.briefing.config.BriefingProperties;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * Shared JDK {@link HttpClient} wrapper for collectors.
 *
 * <ul>
 *   <li>Per-request connect and request timeout from {@code briefing.collector.timeout-ms}
 *       (default 8000 ms), so one slow source cannot stall others.</li>
 *   <li>Follows normal redirects, sends a reasonable User-Agent and a per-call Accept
 *       header.</li>
 *   <li>Maps failures to safe categories: {@code timeout}, {@code http <status>},
 *       {@code network error}, {@code response too large}, {@code parse error}.</li>
 * </ul>
 */
@Component
public class HttpFetcher {

    public static final String USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AIBriefingCard/0.1";
    private static final int MAX_BODY_BYTES = 4 * 1024 * 1024;

    private final HttpClient client;
    private final long timeoutMs;

    @Autowired
    public HttpFetcher(BriefingProperties properties) {
        this(properties.getCollector().getTimeoutMs());
    }

    public HttpFetcher(long configuredTimeoutMs) {
        this.timeoutMs = Math.max(50L, configuredTimeoutMs);
        this.client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(timeoutMs))
                .followRedirects(HttpClient.Redirect.NORMAL)
                .version(HttpClient.Version.HTTP_1_1)
                .build();
    }

    public long timeoutMs() {
        return timeoutMs;
    }

    /** Performs a GET request; never throws for remote/network failures. */
    public CollectorResult<FetchedResource> get(String url, String accept) {
        if (url == null || url.isBlank()) {
            return CollectorResult.error("network error");
        }
        URI uri;
        try {
            uri = URI.create(url.trim());
        } catch (IllegalArgumentException e) {
            return CollectorResult.error("network error");
        }
        String scheme = uri.getScheme();
        if (scheme == null
                || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
                || uri.getHost() == null) {
            return CollectorResult.error("network error");
        }
        try {
            HttpRequest request = HttpRequest.newBuilder(uri)
                    .timeout(Duration.ofMillis(timeoutMs))
                    .header("Accept", accept)
                    .header("User-Agent", USER_AGENT)
                    .GET()
                    .build();
            HttpResponse<byte[]> response = client.send(request, HttpResponse.BodyHandlers.ofByteArray());
            int status = response.statusCode();
            if (status < 200 || status >= 300) {
                return CollectorResult.error("http " + status);
            }
            byte[] body = response.body();
            if (body == null) {
                return CollectorResult.error("parse error");
            }
            if (body.length > MAX_BODY_BYTES) {
                return CollectorResult.error("response too large");
            }
            String contentType = response.headers().firstValue("Content-Type").orElse("");
            return CollectorResult.ok(new FetchedResource(body, contentType));
        } catch (HttpTimeoutException e) {
            return CollectorResult.error("timeout");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return CollectorResult.error("timeout");
        } catch (IOException | RuntimeException e) {
            // Privacy: never surface raw exception messages (they may contain URL/path data).
            return CollectorResult.error("network error");
        }
    }
}
