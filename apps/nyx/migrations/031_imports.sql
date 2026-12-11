-- Runs as nyx_owner. Importing a folder or a zip: the runs, the one-time upload addresses, and writing into a shared place.
--
-- nyx.imports: one row per import, the person's own (a policy keeps every other person out, so another person's import is "not found").
-- It holds the counts, the state and the list of files with what each would do (paths and titles, never page text); the files themselves are
-- staged on disk and deleted when the import ends or after 24 hours.
-- nyx.import_tokens: the one-time upload address. Only the sha256 of the secret part is kept. A person can add rows for themselves and never
-- read any: the upload route checks a token through the two definer functions below (peek: the stored hash for one id, compared by the server
-- in constant time; consume: the single use, atomic).
-- nyx.import_sweep: ends what is overdue, forgets old rows, and says which imports still need their files. nyx.import_claim_stuck: an import that
-- was committing when the server stopped can be taken over by whoever asks first, once its heartbeat is stale.
-- nyx.import_shared_write: one page into a team or the company by a curator of that place (the page policy allows only Mine writes).

create table nyx.imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references nyx.users (id),
  place text not null check (place in ('mine', 'team', 'company')),
  team_id uuid references nyx.teams (id),
  state text not null check (state in ('uploading', 'previewed', 'committing', 'done', 'failed', 'expired', 'cancelled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  heartbeat_at timestamptz not null default now(),
  plan_at bigint,
  summary jsonb,
  items jsonb,
  staged_bytes bigint not null default 0,
  reserved_bytes bigint not null default 0, -- while uploading: the part of the person's share this upload may fill
  result jsonb,
  constraint imports_team_shape check ((place = 'team') = (team_id is not null))
);
create index imports_user_idx on nyx.imports (user_id, created_at desc);
alter table nyx.imports enable row level security; alter table nyx.imports force row level security;
create policy imports_own on nyx.imports for all to nyx_app
  using (user_id = (select nyx.me())) with check (user_id = (select nyx.me()));
grant select, insert, update on nyx.imports to nyx_app;

create table nyx.import_tokens (
  id uuid primary key,
  secret_hash bytea not null check (octet_length(secret_hash) = 32),
  user_id uuid not null references nyx.users (id),
  place text not null check (place in ('mine', 'team', 'company')),
  team_id uuid references nyx.teams (id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes',
  used_at timestamptz,
  constraint import_tokens_team_shape check ((place = 'team') = (team_id is not null))
);
alter table nyx.import_tokens enable row level security; alter table nyx.import_tokens force row level security;
create policy import_tokens_add on nyx.import_tokens for insert to nyx_app with check (user_id = (select nyx.me()));
grant insert on nyx.import_tokens to nyx_app;

-- The stored hash and the binding of a token that is unused, not expired, and whose person is enabled. Nothing is changed here.
create function nyx.import_token_peek(p_id uuid) returns table (secret_hash bytea, user_id uuid, place text, team_id uuid)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select t.secret_hash, t.user_id, t.place, t.team_id
    from nyx.import_tokens t join nyx.users u on u.id = t.user_id and not u.disabled
   where t.id = p_id and t.used_at is null and t.expires_at > pg_catalog.now()
$$;

-- Uses the token once: the first call gets the binding, every later (or overdue) call gets nothing.
create function nyx.import_token_consume(p_id uuid) returns table (user_id uuid, place text, team_id uuid)
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  update nyx.import_tokens t set used_at = pg_catalog.now()
   where t.id = p_id and t.used_at is null and t.expires_at > pg_catalog.now()
     and exists (select 1 from nyx.users u where u.id = t.user_id and not u.disabled)
  returning t.user_id, t.place, t.team_id
$$;

-- Housekeeping, run at start and every hour. Returns the ids of the imports that still need their staged files.
create function nyx.import_sweep() returns setof uuid
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  update nyx.imports set state = 'expired' where state = 'previewed' and expires_at <= pg_catalog.now();
  -- An upload that never finished, or a commit nobody picked up for a day, will not finish by itself.
  update nyx.imports set state = 'failed' where state = 'uploading' and created_at < pg_catalog.now() - interval '1 hour';
  update nyx.imports set state = 'failed' where state = 'committing' and heartbeat_at < pg_catalog.now() - interval '1 day';
  delete from nyx.import_tokens where expires_at < pg_catalog.now() - interval '1 day';
  delete from nyx.imports where state in ('done', 'failed', 'expired', 'cancelled') and created_at < pg_catalog.now() - interval '30 days';
  return query select i.id from nyx.imports i where i.state in ('uploading', 'previewed', 'committing');
end
$$;

-- A commit whose server stopped: its heartbeat is stale. The first caller takes it over (the heartbeat is renewed) and finishes it.
create function nyx.import_claim_stuck(p_stale_seconds int) returns table (id uuid, user_id uuid, place text, team_id uuid)
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  update nyx.imports i set heartbeat_at = pg_catalog.now()
   where i.state = 'committing' and i.heartbeat_at < pg_catalog.now() - pg_catalog.make_interval(secs => p_stale_seconds)
  returning i.id, i.user_id, i.place, i.team_id
$$;

-- One imported page in a team or the company. The caller must be a curator of that place. A page with this source in the place that exists
-- already (anyone's) is never touched by 'create' (the answer is no row). 'update' needs the page to be current, at p_expect_version, and imported by
-- the caller (the app's own rule: an import only ever changes what the same person imported). The company has no 'team' form (its id is not a team's).
-- p_archive archives the page right after the write (a note marked superseded). Returns the page's version after all of it.
create function nyx.import_shared_write(p_kind text, p_place text, p_team uuid, p_source_id text, p_title text, p_one_line text, p_aliases text[],
  p_body text, p_section text, p_source text, p_source_date date, p_created timestamptz, p_updated timestamptz, p_checked date, p_review_by date,
  p_expect_version int, p_archive boolean) returns table (id uuid, version int)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  gate uuid := case when p_place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else p_team end;
  tgt uuid := case when p_place = 'team' then p_team else null end;
  pid uuid;
  ver int;
  via0 text := coalesce(pg_catalog.current_setting('nyx.v_via', true), '');
begin
  if me is null or p_place not in ('team', 'company') or (p_place = 'team' and (p_team is null or p_team = '00000000-0000-0000-0000-00000000c0c0'::uuid))
     or not nyx.is_curator(gate) then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  if p_kind not in ('create', 'update') then
    raise exception 'bad kind' using errcode = 'NX400';
  end if;
  if p_kind = 'create' then
    if exists (select 1 from nyx.pages q where q.place = p_place and q.team_id is not distinct from tgt and q.source_kind = 'wiki' and q.source_id = p_source_id) then
      return;
    end if;
    perform pg_catalog.set_config('nyx.v_kind', 'import', true);
    perform pg_catalog.set_config('nyx.v_via', 'import', true);
    insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, section, source_kind, source_id, source, source_date,
                           checked_date, review_by, created_at, updated_at)
    values (p_place, me, tgt, p_title, coalesce(p_one_line, ''), coalesce(p_aliases, '{}'), p_body, p_section, 'wiki', p_source_id, p_source, p_source_date,
            p_checked, p_review_by, coalesce(p_created, pg_catalog.now()), coalesce(p_updated, pg_catalog.now()))
    returning nyx.pages.id, nyx.pages.version into pid, ver;
  elsif p_kind = 'update' then
    select q.id into pid from nyx.pages q
     where q.place = p_place and q.team_id is not distinct from tgt and q.source_kind = 'wiki' and q.source_id = p_source_id
       and q.status = 'current' and q.version = p_expect_version and q.owner_user = me for update;
    if pid is null then return; end if;
    perform pg_catalog.set_config('nyx.v_kind', 'import', true);
    perform pg_catalog.set_config('nyx.v_via', 'import', true);
    update nyx.pages q set title = p_title, one_line = coalesce(p_one_line, q.one_line), aliases = coalesce(p_aliases, q.aliases), body = p_body,
           source = p_source, source_date = p_source_date, checked_date = coalesce(p_checked, q.checked_date), review_by = coalesce(p_review_by, q.review_by)
     where q.id = pid returning q.version into ver;
  end if;
  if p_archive then
    update nyx.pages q set status = 'archived' where q.id = pid returning q.version into ver;
  end if;
  insert into nyx.audit_log (user_id, action, place, page_id, detail) values (me, 'import', p_place, pid, '{}');
  perform pg_catalog.set_config('nyx.v_kind', '', true);
  perform pg_catalog.set_config('nyx.v_via', via0, true);
  id := pid; version := ver;
  return next;
end
$$;

revoke execute on all functions in schema nyx from public;
grant execute on function nyx.import_token_peek(uuid), nyx.import_token_consume(uuid), nyx.import_sweep(), nyx.import_claim_stuck(int),
  nyx.import_shared_write(text, text, uuid, text, text, text, text[], text, text, text, date, timestamptz, timestamptz, date, date, int, boolean) to nyx_app;
