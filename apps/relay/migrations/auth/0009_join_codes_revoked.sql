-- A join code that the owner took out of JOIN_CODE (changed or removed it) before anyone used it is cancelled at the next boot:
-- revoked_at is set and the relay answers `revoked` to it. A code that was already used stays as it was (its key can still recover a
-- lost answer).
alter table auth_join_codes add column revoked_at integer;
