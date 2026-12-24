-- Lock Screen box (#1713): a one-time ticket for the box's own token. The start push carries a random 32-byte ticket next to the mark; only its
-- sha256 is kept here, stored BEFORE the push goes to Apple. The app can then hand over the box's token (POST /api/push/activity/box) without a
-- page. One phone, one start: a new start replaces it; the end of the box, switch off, sign-out and a removed phone void it (the row goes or the
-- device stops being live); `ticket_exp` is 12 hours after the start. `ticket_changes` counts token changes made with it (at most 5; clearing
-- the box still works after that). Additive: a relay from before this migration ignores the columns and runs on the same database.
alter table core_follow_activity add column ticket_hash text;
alter table core_follow_activity add column ticket_exp integer;
alter table core_follow_activity add column ticket_changes integer not null default 0;
create index core_follow_activity_ticket on core_follow_activity (ticket_hash);
