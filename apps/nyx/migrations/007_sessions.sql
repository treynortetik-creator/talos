-- Runs as nyx_owner. Web sessions. The cookie carries 32 random bytes; only their sha256 is stored here.
-- nyx_app has NO privilege on this table: it reaches it only through the three definer functions below, so it can never read a hash.
create table nyx.sessions (
  id_hash bytea primary key check (length(id_hash) = 32),
  user_id uuid not null references nyx.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  last_used timestamptz not null default now()
);
create index sessions_user_idx on nyx.sessions (user_id);
alter table nyx.sessions enable row level security;
alter table nyx.sessions force row level security;
-- No policy and no grant for nyx_app on purpose.

-- A session lives 14 days since it was last used and 30 days since it was created, whichever ends first.
create function nyx.session_create(p_user uuid, p_hash bytea) returns boolean
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if not exists (select 1 from nyx.users where id = p_user and not disabled) then
    return false;
  end if;
  delete from nyx.sessions where user_id = p_user
     and (last_used < pg_catalog.now() - interval '14 days' or created_at < pg_catalog.now() - interval '30 days');
  insert into nyx.sessions (id_hash, user_id) values (p_hash, p_user);
  return true;
end
$$;

-- Returns the person's id and stamps last_used, or null (unknown, expired, or the person is disabled).
create function nyx.session_lookup(p_hash bytea) returns uuid
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare v uuid;
begin
  update nyx.sessions s set last_used = pg_catalog.now()
    from nyx.users u
   where s.id_hash = p_hash and u.id = s.user_id and not u.disabled
     and s.last_used > pg_catalog.now() - interval '14 days'
     and s.created_at > pg_catalog.now() - interval '30 days'
  returning s.user_id into v;
  if v is null then
    delete from nyx.sessions where id_hash = p_hash;  -- expired or orphaned: clean up, and say nothing about which
  end if;
  return v;
end
$$;

create function nyx.session_delete(p_hash bytea) returns void
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  delete from nyx.sessions where id_hash = p_hash
$$;

-- Disabling a person ends every session of theirs at once.
create function nyx.users_end_sessions() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if new.disabled and not old.disabled then
    delete from nyx.sessions where user_id = new.id;
  end if;
  return null;
end
$$;
create trigger users_end_sessions after update of disabled on nyx.users
  for each row execute function nyx.users_end_sessions();

revoke execute on function nyx.session_create(uuid, bytea), nyx.session_lookup(bytea), nyx.session_delete(bytea), nyx.users_end_sessions() from public;
grant execute on function nyx.session_create(uuid, bytea), nyx.session_lookup(bytea), nyx.session_delete(bytea) to nyx_app;
