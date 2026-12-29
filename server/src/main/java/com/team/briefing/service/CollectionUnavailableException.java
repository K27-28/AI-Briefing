package com.team.briefing.service;

/**
 * Raised when online collection has no usable data source at all (every RSS source failed
 * and weather is unavailable). The message is safe to expose as the job failure summary.
 */
public class CollectionUnavailableException extends RuntimeException {

    public CollectionUnavailableException(String message) {
        super(message);
    }
}
