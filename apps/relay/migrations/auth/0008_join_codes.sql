-- One-time join codes (POST /bridge/join). The relay keeps only the sha256 of a code, never the code. A code is seeded from the
-- JOIN_CODE variable at first boot with a 7-day life, and is used once: consumed_at and consumed_by_pubkey record the Mac that
-- redeemed it, so that same key asking again (its answer was lost on the way back) is told ok again and any other key is told used.
create table auth_join_codes (
  code_hash text primary key,           -- sha256 of the code, lowercase hex
  expires_at integer not null,          -- ms
  consumed_at integer,                  -- ms; null until redeemed
  consumed_by_pubkey text               -- raw Ed25519, base64url, of the key that redeemed it
);
