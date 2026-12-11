-- Runs as nyx_owner. What /api/me, /api/start and the page reads need.

-- People: an opaque stable id for the client, and an optional time zone (null = not set; the code uses UTC meanwhile).
alter table nyx.users add column public_id text not null default ('p_' || replace(gen_random_uuid()::text, '-', ''));
alter table nyx.users add constraint users_public_id_shape check (public_id ~ '^p_[0-9a-f]{32}$');
create unique index users_public_id_uniq on nyx.users (public_id);
alter table nyx.users add column time_zone text;

create function nyx.set_my_time_zone(p_tz text) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if nyx.me() is null then raise exception 'not allowed' using errcode = 'NX403'; end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names n where n.name = p_tz) then
    raise exception 'unknown time zone' using errcode = 'NX422';
  end if;
  update nyx.users set time_zone = p_tz where id = nyx.me();
end
$$;
create function nyx.my_time_zone() returns text
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select time_zone from nyx.users where id = nyx.me()
$$;

-- The brief settings, one row per person (own row only).
create table nyx.user_settings (
  user_id uuid primary key references nyx.users (id),
  -- enabled = "this person has a scheduled morning run"; off by default (an ask-only person).
  brief_enabled boolean not null default false,
  brief_time text not null default '07:30' check (brief_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  brief_workdays text[] not null default '{mon,tue,wed,thu,fri}'
    check (cardinality(brief_workdays) between 1 and 7 and brief_workdays <@ array['mon','tue','wed','thu','fri','sat','sun'])
);
alter table nyx.user_settings enable row level security; alter table nyx.user_settings force row level security;
create policy user_settings_own on nyx.user_settings for all to nyx_app
  using (user_id = (select nyx.me())) with check (user_id = (select nyx.me()));
grant select, insert, update on nyx.user_settings to nyx_app;

-- Deployment settings, written by the owner of the deployment (admin set-config).
create table nyx.config (
  key text primary key check (key in ('company_name', 'backup_days')),
  value text not null
);
alter table nyx.config enable row level security; alter table nyx.config force row level security;
create policy config_read on nyx.config for select to nyx_app using ((select nyx.me()) is not null);
grant select on nyx.config to nyx_app;

-- Set-up progress and open items: read-only here (the assistant writes them in a later slice). Own rows only.
create table nyx.setup (
  user_id uuid primary key references nyx.users (id),
  answers jsonb not null default '{}',
  current_question int,
  sources jsonb not null default '[]',
  last_activity_at timestamptz,
  done boolean not null default false,
  done_at timestamptz
);
alter table nyx.setup enable row level security; alter table nyx.setup force row level security;
create policy setup_own on nyx.setup for select to nyx_app using (user_id = (select nyx.me()));
grant select on nyx.setup to nyx_app;

create table nyx.open_items (
  id uuid primary key default gen_random_uuid(),
  owner_user uuid not null references nyx.users (id),
  text text not null,
  due_date date,
  source_kind text,
  source_id text,
  link text,
  done_at timestamptz,
  created_at timestamptz not null default now()
);
create index open_items_owner_idx on nyx.open_items (owner_user);
alter table nyx.open_items enable row level security; alter table nyx.open_items force row level security;
create policy open_items_own on nyx.open_items for select to nyx_app using (owner_user = (select nyx.me()));
grant select on nyx.open_items to nyx_app;

-- Pages: a section, and who last confirmed the page is still right (no version is written for that).
alter table nyx.pages add column section text;
alter table nyx.pages add column checked_by uuid references nyx.users (id);
alter table nyx.pages add column checked_at timestamptz;

-- "Still right" changes the dates only: no new version, no new history row.
create or replace function nyx.pages_before_update() returns trigger
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if pg_catalog.current_setting('nyx.checking', true) = '1' then
    new.version := old.version;
    new.updated_at := old.updated_at;
    return new;
  end if;
  -- Opening a brief only stamps opened_at: not a content write.
  if (pg_catalog.to_jsonb(new) - 'opened_at' - 'tsv' - 'updated_at' - 'version')
     is not distinct from (pg_catalog.to_jsonb(old) - 'opened_at' - 'tsv' - 'updated_at' - 'version') then
    new.version := old.version;
    new.updated_at := old.updated_at;
    return new;
  end if;
  new.version := old.version + 1;
  new.updated_at := pg_catalog.now();
  return new;
end
$$;

create function nyx.check_page(p_id uuid, p_base int, p_today date) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pg nyx.pages%rowtype;
begin
  if me is null then raise exception 'not allowed' using errcode = 'NX403'; end if;
  select * into pg from nyx.pages where id = p_id and status = 'current' and page_type = 'page' for update;
  if not found or not nyx.can_read(pg.place, pg.owner_user, pg.team_id) then
    raise exception 'page not found' using errcode = 'NX404';
  end if;
  if not ((pg.place = 'mine' and pg.owner_user = me) or (pg.place <> 'mine' and nyx.can_review(pg.place, pg.team_id, pg.id))) then
    raise exception 'only the owner or a curator can mark this page as still right' using errcode = 'NX403';
  end if;
  if pg.version <> p_base then
    raise exception 'the page is now at version %', pg.version using errcode = 'NX409';
  end if;
  perform pg_catalog.set_config('nyx.checking', '1', true);
  update nyx.pages set checked_date = p_today, review_by = p_today + 180, checked_at = pg_catalog.now(), checked_by = me where id = pg.id;
  perform pg_catalog.set_config('nyx.checking', '', true);
  insert into nyx.audit_log (user_id, action, place, page_id, detail)
  values (me, 'check', pg.place, pg.id, pg_catalog.jsonb_build_object('version', pg.version));
  return pg_catalog.jsonb_build_object('version', pg.version);
end
$$;

-- Curators of a place, for a person who can read that place (the roster itself is not readable by non-members).
create function nyx.place_curators(p_place text, p_team uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select m.user_id from nyx.team_members m join nyx.users u on u.id = m.user_id and not u.disabled
   where m.curator and nyx.me() is not null
     and ((p_place = 'company' and m.team_id = '00000000-0000-0000-0000-00000000c0c0')
       or (p_place = 'team' and m.team_id = p_team and nyx.is_member(p_team)))
   order by m.user_id
$$;

-- last_change.self_approved: from the merge's audit detail, for a person who can read the page.
create function nyx.page_self_approved(p_id uuid, p_version int) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (
    select 1 from nyx.audit_log a join nyx.pages p on p.id = a.page_id
     where a.page_id = p_id and a.action = 'merge' and (a.detail ->> 'version')::int = p_version
       and coalesce((a.detail ->> 'self_merge')::boolean, false) and nyx.can_read(p.place, p.owner_user, p.team_id))
$$;

revoke execute on function nyx.set_my_time_zone(text), nyx.my_time_zone(), nyx.check_page(uuid, int, date), nyx.place_curators(text, uuid),
  nyx.page_self_approved(uuid, int) from public;
grant execute on function nyx.set_my_time_zone(text), nyx.my_time_zone(), nyx.check_page(uuid, int, date), nyx.place_curators(text, uuid),
  nyx.page_self_approved(uuid, int) to nyx_app;
