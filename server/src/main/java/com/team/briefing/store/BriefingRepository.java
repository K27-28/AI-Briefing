package com.team.briefing.store;

import com.team.briefing.domain.SnapshotCandidate;
import com.team.briefing.domain.SnapshotSource;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

/** Automatic briefings keyed by (date, slot). */
@Repository
public class BriefingRepository {

    private static final String COLUMNS =
            "id, date, slot, status, generated_at, payload, tokens, last_error";

    private final JdbcTemplate jdbc;

    private final RowMapper<SnapshotRow> rowMapper = (rs, rowNum) -> new SnapshotRow(
            rs.getLong("id"),
            rs.getString("date"),
            rs.getString("slot"),
            rs.getString("status"),
            rs.getString("generated_at"),
            rs.getString("payload"),
            rs.getString("tokens"),
            rs.getString("last_error"));

    public BriefingRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public long insert(SnapshotRow row) {
        return JdbcSupport.insertAndReturnId(jdbc,
                "INSERT INTO briefings (date, slot, status, generated_at, payload, tokens, last_error) "
                        + "VALUES (?, ?, ?, ?, ?, ?, ?)",
                row.date(), row.slot(), row.status(), row.generatedAt(), row.payload(), row.tokens(),
                row.lastError());
    }

    public long count() {
        Long count = jdbc.queryForObject("SELECT COUNT(*) FROM briefings", Long.class);
        return count == null ? 0L : count;
    }

    public List<SnapshotCandidate> findReadyCandidates() {
        return jdbc.query(
                "SELECT id, generated_at FROM briefings "
                        + "WHERE status = 'ready' AND generated_at IS NOT NULL AND payload IS NOT NULL",
                (rs, rowNum) -> new SnapshotCandidate(
                        SnapshotSource.AUTO, rs.getLong("id"), rs.getString("generated_at")));
    }

    public Optional<SnapshotRow> findById(long id) {
        return jdbc.query("SELECT " + COLUMNS + " FROM briefings WHERE id = ?", rowMapper, id)
                .stream().findFirst();
    }

    public Optional<SnapshotRow> findByDateAndSlot(String date, String slot) {
        return jdbc.query("SELECT " + COLUMNS + " FROM briefings WHERE date = ? AND slot = ?",
                rowMapper, date, slot).stream().findFirst();
    }

    /**
     * Internal persistence row. {@code payload} holds the serialized snapshot JSON;
     * {@code tokens} is available for future LLM usage (NULL in 8.2); {@code lastError}
     * is the failure summary for failed rows.
     */
    public record SnapshotRow(
            long id,
            String date,
            String slot,
            String status,
            String generatedAt,
            String payload,
            String tokens,
            String lastError) {
    }
}
