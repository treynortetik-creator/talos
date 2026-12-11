-- Runs as nyx_owner with search_path = nyx, pg_catalog (set by the runner).

create table nyx.users (
  id uuid primary key default gen_random_uuid(),
  handle text not null unique check (handle ~ '^[a-z0-9_-]+$'),
  display_name text not null,
  disabled boolean not null default false
);

create table nyx.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null unique
);
-- Built-in "company" team. Company curators are its members with curator = true.
insert into nyx.teams (id, name) values ('00000000-0000-0000-0000-00000000c0c0', 'company');

create table nyx.team_members (
  team_id uuid not null references nyx.teams (id) on delete cascade,
  user_id uuid not null references nyx.users (id),
  curator boolean not null default false,
  primary key (team_id, user_id)
);

create function nyx.alias_text(a text[]) returns text
  language sql immutable parallel safe set search_path = pg_catalog
  as $$ select pg_catalog.array_to_string(a, ' ') $$;

create table nyx.pages (
  id uuid primary key default gen_random_uuid(),
  place text not null check (place in ('mine', 'team', 'company')),
  owner_user uuid references nyx.users (id),
  team_id uuid references nyx.teams (id),
  page_type text not null default 'page' check (page_type in ('page', 'brief')),
  title text not null,
  one_line text not null default '',
  aliases text[] not null default '{}',
  body text not null default '',
  source text,
  source_date date,
  checked_date date,
  review_by date,
  status text not null default 'current' check (status in ('current', 'archived')),
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- mined provenance (mine pages saved from a source)
  source_kind text,
  source_id text,
  link text,
  quote text,
  -- brief fields
  brief_state text check (brief_state in ('arrived', 'partial', 'missing')),
  brief_missing text[] not null default '{}',
  opened_at timestamptz,
  tsv tsvector generated always as (
    setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english'::regconfig, nyx.alias_text(aliases)), 'A') ||
    setweight(to_tsvector('english'::regconfig, coalesce(one_line, '')), 'B') ||
    setweight(to_tsvector('english'::regconfig, coalesce(body, '')), 'C')
  ) stored,
  constraint pages_team_id_only_for_team check ((place = 'team') = (team_id is not null)),
  constraint pages_owner_required check (owner_user is not null or place <> 'mine'),
  constraint pages_governed_fields check (
    place = 'mine' or (owner_user is not null and source is not null and source_date is not null)),
  constraint pages_brief_shape check ((page_type = 'brief') = (brief_state is not null)),
  constraint pages_brief_only_mine check (page_type = 'page' or place = 'mine'),
  constraint pages_brief_partial_lists check (brief_state is distinct from 'partial' or cardinality(brief_missing) > 0)
);
create index pages_tsv_idx on nyx.pages using gin (tsv);
create index pages_owner_idx on nyx.pages (owner_user);
create unique index pages_provenance_uniq on nyx.pages (owner_user, source_kind, source_id)
  where source_kind is not null and source_id is not null;

create table nyx.page_versions (
  page_id uuid not null references nyx.pages (id),
  version int not null,
  snapshot jsonb not null,
  place text not null,
  owner_user uuid,
  team_id uuid,
  editor uuid references nyx.users (id),
  at timestamptz not null default now(),
  primary key (page_id, version)
);

create table nyx.proposals (
  id uuid primary key default gen_random_uuid(),
  page_id uuid references nyx.pages (id),
  place text not null check (place in ('team', 'company')),
  team_id uuid references nyx.teams (id),
  base_version int,
  title text,
  one_line text,
  aliases text[],
  body text,
  reason text not null,
  source text not null,
  source_date date not null,
  proposer uuid not null references nyx.users (id),
  state text not null default 'open' check (state in ('open', 'merged', 'rejected', 'withdrawn')),
  reviewer uuid references nyx.users (id),
  review_note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  constraint proposals_team_shape check ((place = 'team') = (team_id is not null)),
  constraint proposals_base_shape check ((page_id is null) = (base_version is null)),
  constraint proposals_new_needs_text check (page_id is not null or (title is not null and body is not null))
);
create index proposals_state_idx on nyx.proposals (state);

create table nyx.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  user_id uuid not null,
  action text not null,
  place text,
  page_id uuid,
  proposal_id uuid,
  detail jsonb not null default '{}'
);

create table nyx.runs (
  user_id uuid not null references nyx.users (id),
  run_id text not null,
  brief_page_id uuid references nyx.pages (id),
  at timestamptz not null default now(),
  result jsonb,
  primary key (user_id, run_id)
);

-- ---------------------------------------------------------------- definer helpers
-- All pin search_path, schema-qualify what they touch, are owned by nyx_owner, and are executable by nyx_app only.

create function nyx.me() returns uuid
  language sql stable security definer set search_path = pg_catalog, nyx as $$
  select u.id from nyx.users u
   where u.id = nullif(pg_catalog.current_setting('nyx.user_id', true), '')::uuid and not u.disabled
$$;

create function nyx.is_member(p_team uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx as $$
  select exists (select 1 from nyx.team_members m where m.team_id = p_team and m.user_id = nyx.me())
$$;

create function nyx.is_curator(p_team uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx as $$
  select exists (select 1 from nyx.team_members m
                  where m.team_id = p_team and m.user_id = nyx.me() and m.curator)
$$;

create function nyx.can_read(p_place text, p_owner uuid, p_team uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx as $$
  select nyx.me() is not null and case p_place
    when 'mine' then p_owner = nyx.me()
    when 'team' then nyx.is_member(p_team)
    when 'company' then true
    else false end
$$;

create function nyx.can_review(p_place text, p_team uuid, p_page uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx as $$
  select nyx.me() is not null and (
    (p_page is not null and exists (select 1 from nyx.pages p where p.id = p_page and p.owner_user = nyx.me()))
    or nyx.is_curator(case when p_place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else p_team end))
$$;

create function nyx.resolve_handle(p_handle text) returns uuid
  language sql stable security definer set search_path = pg_catalog, nyx as $$
  select id from nyx.users where handle = p_handle
$$;

-- ---------------------------------------------------------------- triggers
create function nyx.pages_before_update() returns trigger
  language plpgsql set search_path = pg_catalog, nyx as $$
begin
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
create trigger pages_before_update before update on nyx.pages
  for each row execute function nyx.pages_before_update();

create function nyx.pages_snapshot() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx as $$
begin
  if tg_op = 'INSERT' or new.version <> old.version then
    insert into nyx.page_versions (page_id, version, snapshot, place, owner_user, team_id, editor)
    values (new.id, new.version, pg_catalog.to_jsonb(new) - 'tsv', new.place, new.owner_user, new.team_id,
            nullif(pg_catalog.current_setting('nyx.user_id', true), '')::uuid);
  end if;
  return null;
end
$$;
create trigger pages_snapshot after insert or update on nyx.pages
  for each row execute function nyx.pages_snapshot();

-- ---------------------------------------------------------------- merge / reject / brief-open
create function nyx.merge_proposal(p_id uuid, p_note text default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  pg nyx.pages%rowtype;
  new_id uuid;
  new_version int;
  is_self boolean;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not (pr.proposer = me or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can merge this proposal' using errcode = 'NX403';
  end if;
  if pr.state <> 'open' then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409';
  end if;

  if pr.page_id is not null then
    select * into pg from nyx.pages where id = pr.page_id for update;
    if pg.version <> pr.base_version then
      raise exception 'stale proposal: written against version %, the page is now at version %; propose again',
        pr.base_version, pg.version using errcode = 'NX409';
    end if;
    update nyx.pages set
      title = coalesce(pr.title, title),
      one_line = coalesce(pr.one_line, one_line),
      aliases = coalesce(pr.aliases, aliases),
      body = coalesce(pr.body, body),
      source = pr.source,
      source_date = pr.source_date,
      checked_date = current_date,
      review_by = current_date + 180
     where id = pg.id
     returning id, version into new_id, new_version;
    is_self := pg.owner_user = me;
  else
    insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, source, source_date,
                           checked_date, review_by)
    values (pr.place, pr.proposer, pr.team_id, pr.title, coalesce(pr.one_line, ''), coalesce(pr.aliases, '{}'),
            pr.body, pr.source, pr.source_date, current_date, current_date + 180)
    returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  end if;

  update nyx.proposals set state = 'merged', reviewer = me, review_note = p_note, decided_at = now()
   where id = pr.id;
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'merge', pr.place, new_id, pr.id,
          pg_catalog.jsonb_build_object('self_merge', is_self, 'version', new_version));
  return pg_catalog.jsonb_build_object('page_id', new_id, 'version', new_version, 'self_merge', is_self);
end
$$;

create function nyx.reject_proposal(p_id uuid, p_note text default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not (pr.proposer = me or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can reject this proposal' using errcode = 'NX403';
  end if;
  if pr.state <> 'open' then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409';
  end if;
  update nyx.proposals set state = 'rejected', reviewer = me, review_note = p_note, decided_at = now()
   where id = pr.id;
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'reject', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'rejected');
end
$$;

-- First owner open of a brief stamps opened_at; later calls return the stored time.
create function nyx.mark_brief_opened(p_id uuid) returns timestamptz
  language plpgsql security definer set search_path = pg_catalog, nyx as $$
declare
  me uuid := nyx.me();
  t timestamptz;
begin
  if me is null then
    return null;
  end if;
  update nyx.pages set opened_at = now()
   where id = p_id and owner_user = me and page_type = 'brief' and opened_at is null
   returning opened_at into t;
  if t is null then
    select opened_at into t from nyx.pages where id = p_id and owner_user = me and page_type = 'brief';
  end if;
  return t;
end
$$;

-- ---------------------------------------------------------------- RLS
alter table nyx.users enable row level security;           alter table nyx.users force row level security;
alter table nyx.teams enable row level security;           alter table nyx.teams force row level security;
alter table nyx.team_members enable row level security;    alter table nyx.team_members force row level security;
alter table nyx.pages enable row level security;           alter table nyx.pages force row level security;
alter table nyx.page_versions enable row level security;   alter table nyx.page_versions force row level security;
alter table nyx.proposals enable row level security;       alter table nyx.proposals force row level security;
alter table nyx.audit_log enable row level security;       alter table nyx.audit_log force row level security;
alter table nyx.runs enable row level security;            alter table nyx.runs force row level security;

create policy users_read on nyx.users for select to nyx_app using (nyx.me() is not null);
create policy teams_read on nyx.teams for select to nyx_app
  using (nyx.me() is not null and (nyx.is_member(id) or id = '00000000-0000-0000-0000-00000000c0c0'));
create policy members_read on nyx.team_members for select to nyx_app
  using (nyx.me() is not null and (user_id = nyx.me() or nyx.is_member(team_id)));

create policy pages_read on nyx.pages for select to nyx_app using (nyx.can_read(place, owner_user, team_id));
create policy pages_insert on nyx.pages for insert to nyx_app
  with check (place = 'mine' and owner_user = nyx.me());
create policy pages_update on nyx.pages for update to nyx_app
  using (place = 'mine' and owner_user = nyx.me())
  with check (place = 'mine' and owner_user = nyx.me());

create policy versions_read on nyx.page_versions for select to nyx_app
  using (nyx.can_read(place, owner_user, team_id));

create policy proposals_read on nyx.proposals for select to nyx_app
  using (nyx.me() is not null and (proposer = nyx.me() or nyx.can_review(place, team_id, page_id)));
create policy proposals_insert on nyx.proposals for insert to nyx_app
  with check (
    proposer = nyx.me() and state = 'open' and reviewer is null
    and (place = 'company' or nyx.is_member(team_id))
    and (page_id is null or exists (
      select 1 from nyx.pages p
       where p.id = proposals.page_id and p.place = proposals.place
         and p.team_id is not distinct from proposals.team_id and p.version = proposals.base_version)));

create policy audit_insert on nyx.audit_log for insert to nyx_app with check (user_id = nyx.me());

create policy runs_all on nyx.runs for all to nyx_app
  using (user_id = nyx.me()) with check (user_id = nyx.me());

-- ---------------------------------------------------------------- grants
grant select on nyx.users, nyx.teams, nyx.team_members, nyx.page_versions to nyx_app;
grant select, insert, update on nyx.pages to nyx_app;      -- RLS limits writes to the owner's mine pages
grant select, insert on nyx.proposals to nyx_app;          -- state changes only through the definer functions
grant insert on nyx.audit_log to nyx_app;                  -- append-only: no select, update or delete
grant select, insert, update on nyx.runs to nyx_app;

revoke execute on all functions in schema nyx from public;
grant execute on function
  nyx.me(), nyx.is_member(uuid), nyx.is_curator(uuid), nyx.can_read(text, uuid, uuid),
  nyx.can_review(text, uuid, uuid), nyx.resolve_handle(text), nyx.alias_text(text[]),
  nyx.merge_proposal(uuid, text), nyx.reject_proposal(uuid, text), nyx.mark_brief_opened(uuid)
  to nyx_app;
