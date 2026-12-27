-- A new Mac without the old Mac's key asks to take over (src/auth/new-mac.ts). A row starts as 'new' (nobody sees it), becomes 'asking'
-- once the owner signed in with a passkey on that Mac, and ends as 'yes' or 'no'; one whose expires_at is past is over whatever it says.
create table auth_new_macs (
  id text primary key,                  -- 16 random bytes, base64url
  pubkey text not null,                 -- the new Mac's raw Ed25519 key, base64url
  name text not null,                   -- what the new Mac calls itself
  nonce text not null,                  -- picked here after the key was known: the four words come from it
  old_key_id text not null,             -- the bridge key a yes replaces; if another is active by then, a yes does nothing
  state text not null check (state in ('new', 'asking', 'yes', 'no')),
  no_device integer not null default 0, -- the owner signed in, but no connected device was left to answer
  created_at integer not null,
  asked_at integer,
  expires_at integer not null,
  answered_at integer,
  answered_by text,                     -- device id
  answered_by_name text
);
-- Bridge keys that a yes ended, so the old Mac can be told why it is turned away.
create table auth_moved_keys (
  key_id text primary key,
  moved_at integer not null
);
