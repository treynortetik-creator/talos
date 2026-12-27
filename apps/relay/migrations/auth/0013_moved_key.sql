-- The public half of a key a move ended: only the Mac that proves it holds that key is told where its agent went. Null for an older row.
alter table auth_moved_keys add column pubkey text;
