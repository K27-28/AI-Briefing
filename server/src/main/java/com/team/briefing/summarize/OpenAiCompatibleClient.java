package com.team.briefing.summarize;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.team.briefing.config.BriefingProperties;
import jakarta.annotation.PreDestroy;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

/**
 * Minimal OpenAI-compatible chat-completions client (non-streaming).
 *
 * <p>Privacy/safety: the API key is resolved from {@code BRIEFING_LLM_API_KEY} (falling
 * back to {@code DEEPSEEK_API_KEY}) and sent only in the {@code Authorization} header.
 * Prompts, response bodies, keys and request URLs are never logged or included in thrown
 * exception messages. Response bodies are capped at 1 MB.</p>
 */
@Component
public class OpenAiCompatibleClient {

    public static final int MAX_RESPONSE_BYTES = 1024 * 1024;
    private static final long MIN_TIMEOUT_MS = 50L;

    private final BriefingProperties properties;
    private final ObjectMapper objectMapper;
    private final Environment environment;
    private final HttpClient httpClient;
    private final long timeoutMs;
    private final ExecutorService bodyReaderPool;

    public OpenAiCompatibleClient(BriefingProperties properties, ObjectMapper objectMapper,
            Environment environment) {
        this.properties = properties;
        this.objectMapper = objectMapper;
        this.environment = environment;
        this.timeoutMs = Math.max(MIN_TIMEOUT_MS, properties.getLlm().getTimeoutMs());
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(timeoutMs))
                .followRedirects(HttpClient.Redirect.NEVER)
                .version(HttpClient.Version.HTTP_1_1)
                .build();
        this.bodyReaderPool = Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "briefing-llm-body");
            thread.setDaemon(true);
            return thread;
        });
    }

    @PreDestroy
    public void shutdown() {
        bodyReaderPool.shutdownNow();
    }

    /**
     * Sends one non-streaming chat completion request and returns the first choice's
     * message content plus optional total token usage.
     */
    public ChatResult complete(String systemPrompt, String userJson) {
        String apiKey = resolveApiKey();
        if (apiKey.isEmpty()) {
            throw new LlmException();
        }
        String model = properties.getLlm().getModel();
        if (model == null || model.isBlank()) {
            throw new LlmException();
        }
        URI endpoint = resolveEndpoint();
        String body;
        try {
            ObjectNode root = objectMapper.createObjectNode();
            root.put("model", model.trim());
            ArrayNode messages = root.putArray("messages");
            ObjectNode system = messages.addObject();
            system.put("role", "system");
            system.put("content", systemPrompt == null ? "" : systemPrompt);
            ObjectNode user = messages.addObject();
            user.put("role", "user");
            user.put("content", userJson == null ? "" : userJson);
            body = objectMapper.writeValueAsString(root);
        } catch (IOException | RuntimeException e) {
            throw new LlmException();
        }

        long deadlineNanos = System.nanoTime() + timeoutMs * 1_000_000L;
        HttpRequest request;
        try {
            request = HttpRequest.newBuilder(endpoint)
                    .timeout(Duration.ofMillis(timeoutMs))
                    .header("Authorization", "Bearer " + apiKey)
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body.getBytes(StandardCharsets.UTF_8)))
                    .build();
        } catch (RuntimeException e) {
            throw new LlmException();
        }

        HttpResponse<InputStream> response;
        try {
            response = httpClient.send(request, HttpResponse.BodyHandlers.ofInputStream());
        } catch (HttpTimeoutException e) {
            throw new LlmException();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new LlmException();
        } catch (IOException | RuntimeException e) {
            throw new LlmException();
        }

        InputStream responseBody = response.body();
        try {
            int status = response.statusCode();
            if (status < 200 || status >= 300) {
                closeQuietly(responseBody);
                throw new LlmException();
            }
            try {
                long declared = response.headers().firstValueAsLong("Content-Length").orElse(-1L);
                if (declared > MAX_RESPONSE_BYTES) {
                    closeQuietly(responseBody);
                    throw new LlmException();
                }
            } catch (NumberFormatException ignored) {
                // Content-Length is advisory; the streaming cap below still applies.
            }
            byte[] bytes = readBounded(responseBody, deadlineNanos);
            return parseCompletion(bytes);
        } catch (LlmException e) {
            closeQuietly(responseBody);
            throw e;
        } catch (RuntimeException e) {
            closeQuietly(responseBody);
            throw new LlmException();
        }
    }

    private byte[] readBounded(InputStream input, long deadlineNanos) {
        if (input == null) {
            throw new LlmException();
        }
        Future<byte[]> future;
        try {
            future = bodyReaderPool.submit(() -> readLimited(input, deadlineNanos));
        } catch (RuntimeException e) {
            closeQuietly(input);
            throw new LlmException();
        }
        try {
            long remaining = deadlineNanos - System.nanoTime();
            if (remaining <= 0) {
                future.cancel(true);
                closeQuietly(input);
                throw new LlmException();
            }
            return future.get(remaining, TimeUnit.NANOSECONDS);
        } catch (TimeoutException e) {
            future.cancel(true);
            closeQuietly(input);
            throw new LlmException();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            future.cancel(true);
            closeQuietly(input);
            throw new LlmException();
        } catch (ExecutionException | RuntimeException e) {
            future.cancel(true);
            closeQuietly(input);
            throw new LlmException();
        }
    }

    private static byte[] readLimited(InputStream input, long deadlineNanos) throws IOException {
        try (InputStream in = input) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int total = 0;
            while (true) {
                if (deadlineNanos - System.nanoTime() <= 0) {
                    throw new IOException("llm response timeout");
                }
                int read = in.read(buffer);
                if (read == -1) {
                    return out.toByteArray();
                }
                if (read == 0) {
                    continue;
                }
                total += read;
                if (total > MAX_RESPONSE_BYTES) {
                    throw new IOException("llm response too large");
                }
                out.write(buffer, 0, read);
            }
        }
    }

    private ChatResult parseCompletion(byte[] bytes) {
        try {
            JsonNode root = objectMapper.readTree(bytes);
            if (root == null || !root.isObject()) {
                throw new LlmException();
            }
            JsonNode choices = root.get("choices");
            if (choices == null || !choices.isArray() || choices.isEmpty()) {
                throw new LlmException();
            }
            JsonNode message = choices.get(0).get("message");
            if (message == null || !message.isObject()) {
                throw new LlmException();
            }
            JsonNode content = message.get("content");
            if (content == null || !content.isTextual()) {
                throw new LlmException();
            }
            Integer tokens = null;
            JsonNode usage = root.get("usage");
            if (usage != null && usage.isObject()) {
                JsonNode total = usage.get("total_tokens");
                if (total != null && total.isIntegralNumber() && total.canConvertToInt()
                        && total.intValue() >= 0) {
                    tokens = total.intValue();
                }
            }
            return new ChatResult(content.asText(), tokens);
        } catch (LlmException e) {
            throw e;
        } catch (IOException | RuntimeException e) {
            throw new LlmException();
        }
    }

    private String resolveApiKey() {
        String key = firstNonBlank(
                environment.getProperty("BRIEFING_LLM_API_KEY"),
                environment.getProperty("briefing.llm.api-key"),
                environment.getProperty("DEEPSEEK_API_KEY"));
        return key == null ? "" : key.trim();
    }

    private URI resolveEndpoint() {
        String base = properties.getLlm().getBaseUrl();
        if (base == null || base.isBlank()) {
            throw new LlmException();
        }
        String normalized = base.trim();
        while (normalized.endsWith("/")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        URI uri;
        try {
            uri = URI.create(normalized + "/chat/completions");
        } catch (IllegalArgumentException e) {
            throw new LlmException();
        }
        String scheme = uri.getScheme();
        if (scheme == null
                || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
                || uri.getHost() == null || uri.getHost().isBlank()) {
            throw new LlmException();
        }
        return uri;
    }

    private static String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value;
            }
        }
        return null;
    }

    private static void closeQuietly(InputStream in) {
        if (in == null) {
            return;
        }
        try {
            in.close();
        } catch (IOException ignored) {
            // Best effort close.
        }
    }

    public record ChatResult(String content, Integer tokens) {
    }
}
