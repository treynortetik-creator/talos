-- When an inbox item last left its snooze (epoch ms). Retention counts BUFFER_DAYS from here instead of from `created_at`, so an
-- item that wakes after its first week is not deleted by the next clean-up. Null: never snoozed, or still in its first snooze.
-- Additive: an older build ignores the column and deletes by `created_at` as before.
alter table hooks_events add column woke_at integer;
