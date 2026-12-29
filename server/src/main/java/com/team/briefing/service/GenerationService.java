package com.team.briefing.service;

import com.team.briefing.config.AsyncConfig;
import com.team.briefing.domain.BriefingSnapshot;
import com.team.briefing.domain.GenerationJob;
import com.team.briefing.store.BriefingVersionRepository;
import com.team.briefing.store.JobRepository;
import com.team.briefing.web.ApiException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.concurrent.RejectedExecutionException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.core.task.TaskExecutor;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Enqueues and executes manual generation jobs.
 *
 * <p>The generation lock is represented by the database: a unique index allows at most one
 * row with status {@code queued} or {@code running}. Checking for an active job and
 * inserting the queued job happen in one transaction, so concurrent callers cannot both
 * be accepted. The lock is released when the job row leaves the active states in the same
 * transaction that stores a successful snapshot.</p>
 */
@Service
public class GenerationService {

    private static final Logger log = LoggerFactory.getLogger(GenerationService.class);
    private static final String GENERIC_FAILURE = "生成失败，请稍后重试";

    private final JobRepository jobRepository;
    private final BriefingVersionRepository versionRepository;
    private final ManualBriefingGenerator generator;
    private final TimeService time;
    private final ObjectMapper objectMapper;
    private final TransactionTemplate transactionTemplate;
    private final TaskExecutor generationExecutor;

    /** Serializes claim attempts inside this JVM so SQLite never sees competing claim writers. */
    private final Object claimMonitor = new Object();

    public GenerationService(JobRepository jobRepository,
            BriefingVersionRepository versionRepository,
            ManualBriefingGenerator generator,
            TimeService time,
            ObjectMapper objectMapper,
            TransactionTemplate transactionTemplate,
            @Qualifier(AsyncConfig.GENERATION_EXECUTOR) TaskExecutor generationExecutor) {
        this.jobRepository = jobRepository;
        this.versionRepository = versionRepository;
        this.generator = generator;
        this.time = time;
        this.objectMapper = objectMapper;
        this.transactionTemplate = transactionTemplate;
        this.generationExecutor = generationExecutor;
    }

    /**
     * Atomically claims the generation lock and creates a queued manual job, then hands it
     * to the single-thread executor. Throws 409 GENERATION_IN_PROGRESS when a job is
     * already queued/running.
     */
    public GenerationJob enqueueManualJob() {
        Instant now = time.now();
        String createdAt = time.format(now);
        String date = time.businessDate(now);

        GenerationJob job;
        synchronized (claimMonitor) {
            try {
                job = transactionTemplate.execute(status -> {
                    if (jobRepository.existsActive()) {
                        throw ApiException.generationInProgress();
                    }
                    long id = jobRepository.insertQueued(date, null, "manual", createdAt);
                    return jobRepository.findById(id)
                            .orElseThrow(() -> new IllegalStateException("Queued job not found after insert"));
                });
            } catch (DataAccessException e) {
                // The unique active-job index rejected a concurrent claim (for example a
                // second process using the same database file).
                if (jobRepository.existsActive()) {
                    throw ApiException.generationInProgress();
                }
                throw e;
            }
        }
        if (job == null) {
            throw new IllegalStateException("Job claim returned no result");
        }

        try {
            generationExecutor.execute(() -> executeJob(job.id()));
        } catch (RejectedExecutionException e) {
            // Log only non-sensitive identifiers, never the exception message or stack trace.
            log.error("Generation executor rejected job {} ({})", job.id(), e.getClass().getName());
            jobRepository.markFailed(job.id(), time.format(time.now()), "生成任务无法调度");
            throw new IllegalStateException("Generation executor rejected job");
        }
        return job;
    }

    public GenerationJob getJob(long id) {
        return jobRepository.findById(id).orElseThrow(ApiException::notFound);
    }

    /** Runs one job on the executor thread: queued -> running -> succeeded/failed. */
    void executeJob(long jobId) {
        if (jobRepository.markRunning(jobId) != 1) {
            return;
        }
        Instant generatedAt = time.now();
        try {
            BriefingSnapshot snapshot = generator.generate(generatedAt);
            String payload = objectMapper.writeValueAsString(snapshot);
            String finishedAt = time.format(generatedAt);
            transactionTemplate.executeWithoutResult(status -> {
                versionRepository.insert(new BriefingVersionRepository.VersionRow(
                        0L, jobId, "ready", snapshot.generatedAt(), payload, null, null));
                if (jobRepository.markSucceeded(jobId, finishedAt) != 1) {
                    throw new IllegalStateException("Job is no longer running");
                }
            });
        } catch (Exception e) {
            // Privacy: the exception message can contain local paths, tokens or other
            // sensitive details. Log only the job id and exception class name; the API/job
            // error stays a generic message.
            log.error("Generation job {} failed ({})", jobId, e.getClass().getName());
            String failureMessage = (e instanceof FixtureUnavailableException
                    || e instanceof CollectionUnavailableException)
                    ? e.getMessage() : GENERIC_FAILURE;
            try {
                jobRepository.markFailed(jobId, time.format(time.now()), failureMessage);
            } catch (Exception markFailure) {
                log.error("Failed to mark generation job {} as failed ({})",
                        jobId, markFailure.getClass().getName());
            }
        }
    }
}
