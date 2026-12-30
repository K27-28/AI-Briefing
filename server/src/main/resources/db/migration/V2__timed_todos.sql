-- Timed todos (additive extension): optional due_at/reminder_at plus backend-internal
-- reminder_sent_at. V1 is kept unchanged so existing databases upgrade smoothly; old rows
-- get NULL in all three new columns and never produce reminders.

ALTER TABLE todos ADD COLUMN due_at TEXT;
ALTER TABLE todos ADD COLUMN reminder_at TEXT;
ALTER TABLE todos ADD COLUMN reminder_sent_at TEXT;

-- Pending reminder lookup: done = 0 AND reminder_at <= now AND reminder_sent_at IS NULL.
CREATE INDEX idx_todos_reminders_pending
    ON todos (done, reminder_sent_at, reminder_at);
