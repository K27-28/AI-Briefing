-- More flexible todo reminders: due-relative (existing behavior), recurring interval for
-- tasks without an exact deadline, or no reminder. Additive only; V1/V2 remain unchanged.

ALTER TABLE todos ADD COLUMN reminder_mode TEXT NOT NULL DEFAULT 'none';
ALTER TABLE todos ADD COLUMN reminder_lead_minutes INTEGER;
ALTER TABLE todos ADD COLUMN reminder_interval_minutes INTEGER;

-- Preserve existing timed reminders across the upgrade. V2 only stored the two
-- instants, so recover the user's effective lead from due_at - reminder_at
-- (clamped to the supported 0..1440 range) instead of assuming the default 15.
UPDATE todos
SET reminder_mode = 'due',
    reminder_lead_minutes = CASE
        WHEN due_at IS NOT NULL AND reminder_at IS NOT NULL THEN
            MIN(1440, MAX(0, CAST(ROUND(
                (julianday(due_at) - julianday(reminder_at)) * 1440.0
            ) AS INTEGER)))
        ELSE NULL
    END
WHERE due_at IS NOT NULL AND reminder_at IS NOT NULL AND reminder_mode = 'none';

CREATE INDEX idx_todos_reminders_v3_pending
    ON todos (done, reminder_mode, reminder_at);
