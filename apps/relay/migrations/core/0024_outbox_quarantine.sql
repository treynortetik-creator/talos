-- An outbox row whose stored frame no longer opens (it fails authentication: a corrupted body, a key it was not sealed
-- with) is set aside instead of resent: `quarantined_at` is when the resend loop found it, in ms on the relay's clock.
-- The resend queries skip such a row, so one bad row cannot stop the rows behind it. It is kept, not deleted, and the
-- usual sweep removes it when it expires.
alter table core_outbox add column quarantined_at integer;
