// Shared by the worker router and the fleet ledger, whichever opens history.sqlite first.
export const INBOUND_CLAIMS_SCHEMA = `CREATE TABLE IF NOT EXISTS inbound_claims (
  message_id TEXT PRIMARY KEY,
  claimed_by TEXT NOT NULL,
  at INTEGER NOT NULL
);`
