-- Lock Screen box (#1713): a box that must be ended, kept apart from the phone's own row. A removed or signed-out phone loses its row at once
-- (nothing more is pushed to it), but the end that takes the box off its Lock Screen may fail (Apple not reachable), or the box may not have
-- reported its token yet. So this keeps either the box's token (sealed) or, for a start whose token has not come, the hash of its ticket (so a late
-- token can still be taken, only to end the box). A row with a token is tried every minute until Apple takes the end, says the box is gone, or
-- `expires_at` (12 hours after the token is known; for a bare ticket, the ticket's own end). It names no phone and no thread.
-- Additive: a relay from before this migration ignores the table.
create table core_follow_ending (
  id text primary key,
  env text not null,
  mark text,
  act_sealed blob,
  ticket_hash text,
  created_at integer not null,
  expires_at integer not null
);
create index core_follow_ending_ticket on core_follow_ending (ticket_hash);
