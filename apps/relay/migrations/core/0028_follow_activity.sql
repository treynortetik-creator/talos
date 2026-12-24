-- Lock Screen box (#1713): one row per phone that turned "Show on the Lock Screen" on. The two Live Activity tokens are kept
-- sealed with the relay's data key (like core_push_devices); the row goes with the phone (switch off, sign-out, revoke).
-- `last_key` is a hash of what the box showed last (states and row references, never a name), so an unchanged box is not pushed twice.
create table core_follow_activity (
  device_id text primary key,           -- d_...
  env text not null,                    -- sandbox | production (which Apple host the tokens belong to)
  start_sealed blob,                    -- sealed {token}: starts a box while the app is closed
  act_sealed blob,                      -- sealed {token}: updates and ends the box that is showing now
  started_at integer,                   -- ms on the relay's clock when a start push was last accepted
  last_key text,
  last_sent_at integer,
  updated_at integer not null
);
