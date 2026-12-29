package com.team.briefing.web;

import com.team.briefing.security.LocalTokenValidator;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Local service boundary for all {@code /api/*} requests:
 * <ol>
 *   <li>Any request carrying an {@code Origin} header is rejected with 403 FORBIDDEN
 *       (checked first, so it wins over 401 and also applies to health and OPTIONS).</li>
 *   <li>{@code GET /api/health} is allowed without a token.</li>
 *   <li>Everything else requires a matching {@code X-Briefing-Token} header, else 401.</li>
 *   <li>Authenticated {@code OPTIONS} requests are rejected with the JSON error envelope
 *       (404 NOT_FOUND): Spring's default OPTIONS handling would otherwise answer 200 with
 *       an empty body, which is not a JSON envelope.</li>
 * </ol>
 * No CORS headers are ever emitted.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class AuthOriginFilter extends OncePerRequestFilter {

    private final LocalTokenValidator tokenValidator;
    private final ObjectMapper objectMapper;

    public AuthOriginFilter(LocalTokenValidator tokenValidator, ObjectMapper objectMapper) {
        this.tokenValidator = tokenValidator;
        this.objectMapper = objectMapper;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
            FilterChain filterChain) throws ServletException, IOException {
        String path = request.getRequestURI();
        if (!isApiPath(path)) {
            filterChain.doFilter(request, response);
            return;
        }
        if (request.getHeader("Origin") != null) {
            writeError(response, HttpServletResponse.SC_FORBIDDEN,
                    ErrorCodes.FORBIDDEN, ErrorCodes.MSG_FORBIDDEN);
            return;
        }
        if (isHealth(request, path)) {
            filterChain.doFilter(request, response);
            return;
        }
        if (!tokenValidator.matches(request.getHeader("X-Briefing-Token"))) {
            writeError(response, HttpServletResponse.SC_UNAUTHORIZED,
                    ErrorCodes.UNAUTHORIZED, ErrorCodes.MSG_UNAUTHORIZED);
            return;
        }
        // No CORS preflight is supported; an authenticated OPTIONS request must still get
        // the unified JSON error envelope instead of Spring's 200 empty-body response.
        if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
            writeError(response, HttpServletResponse.SC_NOT_FOUND,
                    ErrorCodes.NOT_FOUND, ErrorCodes.MSG_NOT_FOUND);
            return;
        }
        filterChain.doFilter(request, response);
    }

    private boolean isApiPath(String path) {
        return path.equals("/api") || path.startsWith("/api/");
    }

    private boolean isHealth(HttpServletRequest request, String path) {
        return "GET".equals(request.getMethod()) && "/api/health".equals(path);
    }

    private void writeError(HttpServletResponse response, int status, String code, String message)
            throws IOException {
        response.setStatus(status);
        response.setContentType("application/json;charset=UTF-8");
        response.setCharacterEncoding("UTF-8");
        response.setHeader("Cache-Control", "no-store");
        objectMapper.writeValue(response.getOutputStream(), ApiEnvelope.error(code, message));
        response.flushBuffer();
    }
}
