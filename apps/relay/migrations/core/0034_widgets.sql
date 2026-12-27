-- The lists the agent made (src/core/widgets.ts): the Mac's last word on each, so a phone's Home Screen can show them while the Mac is
-- away, and one narrow key per phone. The list is sealed with the data key; of a key only its hash is kept.
create table core_widgets (
  widget_id text primary key,
  sealed blob not null
);
create table core_widget_keys (
  device_id text primary key,
  id text not null unique,
  -- the key lives as long as this sign-in: signed out, revoked or run out, it opens nothing
  session_id text not null,
  secret_hash text not null unique,
  created_at integer not null
);
