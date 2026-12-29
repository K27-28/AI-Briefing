package com.team.briefing.collector;

/** Raw HTTP response body plus its Content-Type header (used for charset detection). */
public record FetchedResource(byte[] body, String contentType) {
}
