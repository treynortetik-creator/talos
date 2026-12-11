-- Runs as nyx_owner. Page History (docs/API.md, the History routes): every version says how it came to be.
--
-- A version now carries `kind` (create, edit, merge, bring_back, restore, import), `via` (web, claude, brief, proposal, import), the older version
-- it brought back, and, for a version that came from a suggestion or a bring back on a shared page, who suggested it, who approved it, and whether
-- that was the same person. The snapshot trigger records only what a session may claim for its own write, from transaction-local settings
-- (nyx.v_kind: create, edit, import or restore; nyx.v_via: web, claude, brief or import; anything else is ignored and the version gets the
-- defaults: edit or create, via null). The facts nobody may claim (merge, bring_back, via proposal, who suggested, who approved, self-approved, what
-- was brought back) are written by merge_proposal and bring_back_version themselves: right after their page write they update that version's row,
-- which only the owner can do. Nothing passes through a setting, so no other definer function and no statement trick can borrow it.
--
-- OLD ROWS (chosen here, once): a merge is taken from the proposals table only (state merged, the decider, the page, and the exact instant of the
-- decision, all of which only definer functions write); the audit is not trusted for it, because any signed-in person could add an audit row
-- (closed below). Other labels come from an audit row only when its author is the version's editor and its instant is the version's: create (via web),
-- delete (via web), restore and the MCP restore ('bring_back': kind restore). Otherwise kind is 'edit' (version 1: 'create') and via stays null (the
-- REST and MCP edits of a Mine page left no audit row, so nothing says which it was). A null via is told as null.
-- Checks: only audit rows whose author was, at this migration, the Mine page's owner, or the owner or a curator of the shared page's place, and whose
-- version the page has reached.

alter table nyx.page_versions add column kind text check (kind in ('create', 'edit', 'merge', 'bring_back', 'restore', 'import'));
alter table nyx.page_versions add column via text check (via in ('web', 'claude', 'brief', 'proposal', 'import'));
alter table nyx.page_versions add column brought_back_from int;
alter table nyx.page_versions add column suggested_by uuid;
alter table nyx.page_versions add column approved_by uuid;
alter table nyx.page_versions add column self_approved boolean not null default false;
alter table nyx.page_versions add column owner_notified_at timestamptz;
alter table nyx.page_versions add constraint page_versions_brought_back_check
  check (brought_back_from is null or (brought_back_from >= 1 and brought_back_from < version));

-- A suggestion can say it brings an older version back; approving it records that on the new version.
alter table nyx.proposals add column brought_back_from int;
alter table nyx.proposals add constraint proposals_brought_back_check
  check (brought_back_from is null or (page_id is not null and brought_back_from >= 1 and brought_back_from < base_version));
alter table nyx.proposals add constraint proposals_brought_back_fk
  foreign key (page_id, brought_back_from) references nyx.page_versions (page_id, version);

-- Checks ("still right" on a page, no new version): kept in a table only check_page writes. (The audit is no source: any signed-in person may add
-- an audit row about any page.) Read through nyx.page_check_rows, which asks the page's own read rule.
create table nyx.page_checks (
  id bigint generated always as identity primary key,
  page_id uuid not null references nyx.pages (id) on delete cascade,
  version int not null,
  at timestamptz not null default now(),
  by_user uuid not null references nyx.users (id)
);
create index page_checks_page_idx on nyx.page_checks (page_id, version desc, id desc);
alter table nyx.page_checks enable row level security; alter table nyx.page_checks force row level security;
-- no policy and no grant for nyx_app: only the definer functions read this table.

insert into nyx.page_checks (page_id, version, at, by_user)
select a.page_id, (a.detail ->> 'version')::int, a.at, a.user_id
  from nyx.audit_log a join nyx.pages p on p.id = a.page_id
 where a.action = 'check' and a.detail ->> 'version' ~ '^[0-9]{1,9}$' and (a.detail ->> 'version')::int between 1 and p.version
   and exists (select 1 from nyx.users u where u.id = a.user_id)
   and (p.owner_user = a.user_id
        or (p.place <> 'mine' and exists (select 1 from nyx.team_members m
             where m.user_id = a.user_id and m.curator and m.team_id = case when p.place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else p.team_id end)))
 order by a.id;

-- ---------------------------------------------------------------- old rows
update nyx.page_versions set kind = case when version = 1 then 'create' else 'edit' end;
update nyx.page_versions set kind = 'import', via = 'import' where version = 1 and snapshot ->> 'source_kind' is not null;
update nyx.page_versions set via = 'brief' where version = 1 and snapshot ->> 'page_type' = 'brief';
update nyx.page_versions v set via = 'web' from nyx.audit_log a
 where a.action = 'create' and a.page_id = v.page_id and v.version = 1 and a.user_id = v.editor and a.at = v.at and v.via is null;
update nyx.page_versions v set via = 'web' from nyx.audit_log a
 where a.action = 'delete' and a.page_id = v.page_id and a.at = v.at and a.user_id = v.editor and v.version > 1 and v.via is null;
update nyx.page_versions v set kind = 'restore' from nyx.audit_log a
 where a.action in ('restore', 'bring_back') and a.page_id = v.page_id and a.at = v.at and a.user_id = v.editor and v.version > 1;
update nyx.page_versions v set
       kind = case when v.version = 1 then 'create' else 'merge' end, via = 'proposal',
       suggested_by = pr.proposer, approved_by = pr.decided_by, self_approved = (pr.proposer = pr.decided_by)
  from nyx.proposals pr
 where pr.state = 'merged' and pr.decided_by is not null and pr.decided_at = v.at and v.editor = pr.decided_by
   and (pr.page_id = v.page_id or (pr.page_id is null and v.version = 1 and v.owner_user = pr.proposer and v.snapshot ->> 'title' = pr.title));
alter table nyx.page_versions alter column kind set not null;
alter table nyx.page_versions alter column kind set default 'edit';

-- ---------------------------------------------------------------- noting a version
create or replace function nyx.pages_snapshot() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  k text := nullif(pg_catalog.current_setting('nyx.v_kind', true), '');
  v text := nullif(pg_catalog.current_setting('nyx.v_via', true), '');
begin
  if tg_op = 'INSERT' or new.version <> old.version then
    -- Only what a session may say about its own write. merge, bring_back and proposal are never taken from here.
    if v is not null and v not in ('web', 'claude', 'brief', 'import') then v := null; end if;
    if k is null or k not in ('create', 'edit', 'restore', 'import') then
      k := case when tg_op = 'INSERT' then 'create' else 'edit' end;
    end if;
    insert into nyx.page_versions (page_id, version, snapshot, place, owner_user, team_id, editor, kind, via)
    values (new.id, new.version, pg_catalog.to_jsonb(new) - 'tsv', new.place, new.owner_user, new.team_id,
            nullif(pg_catalog.current_setting('nyx.user_id', true), '')::uuid, k, v);
  end if;
  return null;
end
$$;

-- last_change.self_approved: from the version itself (written only by the definer functions), not from the audit: any signed-in person can add
-- an audit row about any page, so the audit says nothing here.
create or replace function nyx.page_self_approved(p_id uuid, p_version int) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (
    select 1 from nyx.page_versions v join nyx.pages p on p.id = v.page_id
     where v.page_id = p_id and v.version = p_version and v.self_approved and nyx.can_read(p.place, p.owner_user, p.team_id))
$$;


-- merge_proposal: the version it writes records kind, via, who suggested it, who approved it, and the older version a suggestion brings back.
create or replace function nyx.merge_proposal(p_id uuid, p_note text default null, p_today date default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  pg nyx.pages%rowtype;
  new_id uuid;
  new_version int;
  is_self boolean;
  roles text[];
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  -- The family's first proposal is locked before this one (the same order resubmit uses), so two approvals or sendings in one family run in turn.
  perform 1 from nyx.proposals where id = nyx.family_root(p_id) for update;
  select * into pr from nyx.proposals where id = p_id for update;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can merge this proposal' using errcode = 'NX403';
  end if;
  if pr.state <> 'open' then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.expires_at <= nyx.now() then
    raise exception 'proposal is already expired' using errcode = 'NX409', hint = 'decided';
  end if;
  -- Approving what someone suggested who can no longer see this place is refused; the reviewer can still reject it.
  if not nyx.user_has_place(pr.proposer, pr.place, pr.team_id) then
    raise exception 'The person who suggested this can no longer see this place' using errcode = 'NX409', hint = 'proposer_left';
  end if;
  -- A copy of this proposal, or of one it came from, was approved already: a second approval would make the page twice.
  if nyx.family_merged(pr.id) then
    raise exception 'a copy of this proposal was already approved' using errcode = 'NX409', hint = 'merged_copy';
  end if;
  roles := nyx.decide_roles(pr.place, pr.team_id, pr.page_id);

  if pr.page_id is not null then
    select * into pg from nyx.pages where id = pr.page_id for update;
    if pg.version <> pr.base_version then
      raise exception 'stale proposal: written against version %, the page is now at version %; propose again',
        pr.base_version, pg.version using errcode = 'NX409', hint = 'moved';
    end if;
    update nyx.pages set
      title = coalesce(pr.title, title),
      one_line = coalesce(pr.one_line, one_line),
      aliases = coalesce(pr.aliases, aliases),
      body = coalesce(pr.body, body),
      section = coalesce(pr.section, section),
      source = pr.source,
      source_date = pr.source_date,
      link = case when pr.source_link is not null then pr.source_link when pr.clear_link then null else link end,
      checked_date = coalesce(p_today, current_date),
      review_by = coalesce(pr.review_by, coalesce(p_today, current_date) + 180)
     where id = pg.id
     returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  else
    insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, section, source, link, source_date,
                           checked_date, review_by)
    values (pr.place, pr.proposer, pr.team_id, pr.title, coalesce(pr.one_line, ''), coalesce(pr.aliases, '{}'),
            pr.body, pr.section, pr.source, pr.source_link, pr.source_date, coalesce(p_today, current_date),
            coalesce(pr.review_by, coalesce(p_today, current_date) + 180))
    returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  end if;

  -- How this version came to be, written here by the function that wrote it (nothing is passed in by a setting).
  update nyx.page_versions set kind = case when pr.page_id is null then 'create' else 'merge' end, via = 'proposal',
         suggested_by = pr.proposer, approved_by = me, self_approved = (pr.proposer = me), brought_back_from = pr.brought_back_from
   where page_id = new_id and version = new_version;
  update nyx.proposals set state = 'merged', decided_by = me, review_note = p_note, decided_at = nyx.now(),
         decided_as = case when 'owner' = any (roles) then 'owner' else 'curator' end,
         owner_notified_at = case when pr.page_id is not null and pg.owner_user is not null and pg.owner_user <> me then nyx.now() else null end
   where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user, note) values (pr.id, 'approved', me, p_note);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'merge', pr.place, new_id, pr.id,
          pg_catalog.jsonb_build_object('self_merge', is_self, 'version', new_version));
  return pg_catalog.jsonb_build_object('page_id', new_id, 'version', new_version, 'self_merge', is_self);
end
$$;


-- answer and resubmit take the link of a new source text.

-- resubmit_proposal: a copy keeps the version the original brings back.
create or replace function nyx.resubmit_proposal(p_id uuid, p_reviewer uuid, p_title text, p_one_line text, p_aliases text[], p_body text, p_section text,
                                      p_reason text, p_source text, p_source_date date, p_source_link text default null, p_clear_link boolean default false) returns uuid
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  cur int;
  nid uuid;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id;
  if not found or not (pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) and not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  perform 1 from nyx.proposals where id = nyx.family_root(p_id) for update;
  select * into pr from nyx.proposals where id = p_id for update;
  if pr.proposer <> me then
    raise exception 'only the proposer can send this again' using errcode = 'NX403';
  end if;
  if not (pr.state in ('changes_requested', 'withdrawn', 'expired')
          or (pr.state in ('open', 'changes_requested') and pr.expires_at <= nyx.now())) then
    raise exception 'proposal cannot be sent again from %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  -- A copy of this proposal (or of one it came from, or of a copy of it) was approved: sending it again would make the page twice.
  if nyx.family_merged(pr.id) then
    raise exception 'a copy of this proposal was already approved' using errcode = 'NX409', hint = 'merged_copy';
  end if;
  -- A member of the family that ran out of time but was not swept yet is expired now, so it does not block this one.
  with x as (update nyx.proposals set state = 'expired'
              where id in (select nyx.family_members(pr.id)) and id <> pr.id and state in ('open', 'changes_requested') and expires_at <= nyx.now() returning id, expires_at)
  insert into nyx.proposal_events (proposal_id, at, kind) select id, expires_at, 'expired' from x;
  -- Any other live member of the family (a copy, a copy of a copy, a sibling) shuts this: two live ones could both be approved.
  if nyx.family_live(pr.id, pr.id) then
    raise exception 'this proposal was already sent again' using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.page_id is not null then
    select version into cur from nyx.pages where id = pr.page_id;
    if cur is distinct from pr.base_version then
      raise exception 'the page moved' using errcode = 'NX409', hint = 'moved';
    end if;
  end if;
  insert into nyx.proposals (page_id, place, team_id, base_version, title, one_line, aliases, body, section, reason, source, source_link, clear_link, source_date, review_by,
                             proposer, reviewer_id, replaces_id, brought_back_from)
  values (pr.page_id, pr.place, pr.team_id, pr.base_version, coalesce(p_title, pr.title), coalesce(p_one_line, pr.one_line),
          coalesce(p_aliases, pr.aliases), coalesce(p_body, pr.body), coalesce(p_section, pr.section), coalesce(p_reason, pr.reason),
          coalesce(p_source, pr.source),
          case when p_source is not null and p_source_link is not null then p_source_link when p_source is not null and p_clear_link then null else pr.source_link end,
          case when p_source is not null and p_source_link is not null then false when p_source is not null and p_clear_link then true else pr.clear_link end,
          coalesce(p_source_date, pr.source_date), pr.review_by,
          me, p_reviewer, pr.id, pr.brought_back_from)
  returning id into nid;
  if pr.state = 'changes_requested' and pr.expires_at > nyx.now() then
    update nyx.proposals set state = 'withdrawn', decided_at = nyx.now() where id = pr.id;
    insert into nyx.proposal_events (proposal_id, kind, by_user) values (pr.id, 'withdrawn', me);
  end if;
  return nid;
end
$$;

-- check_page also writes a row of nyx.page_checks: History's checks come from there (nobody but this function can write it).
create or replace function nyx.check_page(p_id uuid, p_base int, p_today date) returns jsonb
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
  update nyx.pages set checked_date = p_today, review_by = p_today + 180, checked_at = pg_catalog.now(), checked_by = me where id = pg.id;
  insert into nyx.page_checks (page_id, version, by_user) values (pg.id, pg.version, me);
  insert into nyx.audit_log (user_id, action, place, page_id, detail)
  values (me, 'check', pg.place, pg.id, pg_catalog.jsonb_build_object('version', pg.version));
  return pg_catalog.jsonb_build_object('version', pg.version);
end
$$;

-- ---------------------------------------------------------------- bring a version back
-- The owner of a Mine page, or the owner or a curator of a shared page, makes an older version the page again, as a NEW version: title, one line, other
-- names, words, section, source (with its link and day) and review date come back; the checked day is today (p_today, the caller's day).
-- Nothing is deleted: the version it replaced stays in the list. A shared page is written directly: suggested_by = approved_by = the caller, self_approved,
-- audited as 'bring_back_version' (detail: the new version, the one it brought back, self_merge true), the way approve_now is audited as 'merge'.
-- (The audit action is not 'bring_back': the MCP tool uses that name for restoring a deleted page.)
--
-- LOCKS: the page row only, taken `for update` the way merge_proposal takes it (merge: the family's first proposal, then the proposal, then the page).
-- This function never touches a proposal, so it holds the last lock of that order and waits for nothing after it: no circle with merge, resubmit,
-- delete, restore or purge is possible. A merge or a delete that holds the page makes this wait, and then it answers on what the page is by then
-- (409 moved when the page's version is no longer the one the caller saw, 404 when the page is gone or deleted).
--   NX404 not found (also: not readable, deleted, archived, a brief, no such version)   NX403 not the owner or a curator
--   NX409 hint 'moved': the page is not at p_base      NX422 hint 'current': that version is the page now; 'same': it says what the page says now
create function nyx.bring_back_version(p_id uuid, p_n int, p_base int, p_today date) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pg nyx.pages%rowtype;
  snap jsonb;
  shared boolean;
  newv int;
  s_aliases text[];
  rb date;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pg from nyx.pages where id = p_id and status = 'current' and page_type = 'page';
  if not found or not nyx.can_read(pg.place, pg.owner_user, pg.team_id) then
    raise exception 'page not found' using errcode = 'NX404';
  end if;
  shared := pg.place <> 'mine';
  if not (case when shared then pg_catalog.cardinality(nyx.decide_roles(pg.place, pg.team_id, pg.id)) > 0 else pg.owner_user = me end) then
    raise exception 'only the owner or a curator can bring a version back' using errcode = 'NX403';
  end if;
  -- The lock (as merge takes it), and everything is read again under it.
  select * into pg from nyx.pages where id = p_id for update;
  if not found or pg.status <> 'current' or pg.page_type <> 'page' or not nyx.can_read(pg.place, pg.owner_user, pg.team_id) then
    raise exception 'page not found' using errcode = 'NX404';
  end if;
  if not (case when shared then pg_catalog.cardinality(nyx.decide_roles(pg.place, pg.team_id, pg.id)) > 0 else pg.owner_user = me end) then
    raise exception 'only the owner or a curator can bring a version back' using errcode = 'NX403';
  end if;
  select v.snapshot into snap from nyx.page_versions v where v.page_id = p_id and v.version = p_n;
  if not found then
    raise exception 'version not found' using errcode = 'NX404';
  end if;
  if pg.version <> p_base then
    raise exception 'the page is now at version %', pg.version using errcode = 'NX409', hint = 'moved';
  end if;
  if p_n >= pg.version then
    raise exception 'that version is the page now' using errcode = 'NX422', hint = 'current';
  end if;
  s_aliases := coalesce((select pg_catalog.array_agg(a.x order by a.i) from pg_catalog.jsonb_array_elements_text(snap -> 'aliases') with ordinality a(x, i)), '{}');
  -- The review date comes back, unless it is already past (the caller's day): then it is a new one, 180 days on, as a check would make it.
  rb := case when (snap ->> 'review_by')::date < p_today then p_today + 180 else (snap ->> 'review_by')::date end;
  if (snap ->> 'title') is not distinct from pg.title and (snap ->> 'one_line') is not distinct from pg.one_line
     and s_aliases is not distinct from pg.aliases and (snap ->> 'body') is not distinct from pg.body
     and (snap ->> 'section') is not distinct from pg.section and (snap ->> 'source') is not distinct from pg.source
     and (snap ->> 'link') is not distinct from pg.link and (snap ->> 'source_date')::date is not distinct from pg.source_date
     and rb is not distinct from pg.review_by then
    raise exception 'that version says what the page says now' using errcode = 'NX422', hint = 'same';
  end if;

  update nyx.pages set
    title = snap ->> 'title', one_line = snap ->> 'one_line', aliases = s_aliases, body = snap ->> 'body', section = snap ->> 'section',
    source = snap ->> 'source', link = snap ->> 'link', source_date = (snap ->> 'source_date')::date, review_by = rb,
    checked_date = p_today
   where id = pg.id
   returning version into newv;
  -- How this version came to be, written here by the function that wrote it. A shared page is written directly by its owner or a curator: they are both
  -- the suggester and the approver, self-approved. The owner is told the way an approval by someone else tells them (owner_notified_at, as merge_proposal sets it).
  update nyx.page_versions set kind = 'bring_back', via = 'web', brought_back_from = p_n,
         suggested_by = case when shared then me end, approved_by = case when shared then me end, self_approved = shared,
         owner_notified_at = case when shared and pg.owner_user is not null and pg.owner_user <> me then pg_catalog.now() end
   where page_id = pg.id and version = newv;
  insert into nyx.audit_log (user_id, action, place, page_id, detail)
  values (me, 'bring_back_version', pg.place, pg.id,
          pg_catalog.jsonb_build_object('version', newv, 'from', p_n, 'self_merge', shared));
  return pg_catalog.jsonb_build_object('version', newv);
end
$$;

-- ---------------------------------------------------------------- the checks of a page
-- Rows of nyx.page_checks for a page the caller can read now (current, not a brief; the page read rule decides). A check sits right after the version it
-- was made on, and a version's place in the list is 2 * version, a check's 2 * version + 1: p_cp and p_cid are the place of the last row already given
-- (rows before it are returned), both null for the first part. Newest first. Returns nothing for a page the caller cannot read.
create function nyx.page_check_rows(p_id uuid, p_cp int, p_cid bigint, p_limit int)
  returns table (id bigint, at timestamptz, by_user uuid, version int)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select c.id, c.at, c.by_user, c.version
    from nyx.page_checks c
   where c.page_id = p_id
     and exists (select 1 from nyx.pages p where p.id = p_id and p.status = 'current' and p.page_type = 'page' and nyx.can_read(p.place, p.owner_user, p.team_id))
     and (p_cp is null or (2 * c.version + 1, c.id) < (p_cp, p_cid))
   order by c.version desc, c.id desc
   limit greatest(p_limit, 0)
$$;
create function nyx.page_check_count(p_id uuid) returns int
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select count(*)::int from nyx.page_checks c
   where c.page_id = p_id
     and exists (select 1 from nyx.pages p where p.id = p_id and p.status = 'current' and p.page_type = 'page' and nyx.can_read(p.place, p.owner_user, p.team_id))
$$;

revoke execute on function nyx.bring_back_version(uuid, int, int, date), nyx.page_check_rows(uuid, int, bigint, int), nyx.page_check_count(uuid) from public;
grant execute on function nyx.bring_back_version(uuid, int, int, date), nyx.page_check_rows(uuid, int, bigint, int), nyx.page_check_count(uuid) to nyx_app;
revoke execute on function nyx.merge_proposal(uuid, text, date), nyx.resubmit_proposal(uuid, uuid, text, text, text[], text, text, text, text, date, text, boolean),
  nyx.check_page(uuid, int, date) from public;

-- ---------------------------------------------------------------- the audit: what the app may write into it
-- (001 let any signed-in person insert any row, about any page, with any `at`. Nothing at runtime reads it any more, but it is a record people look at.)
-- The app writes only its own list of actions, about pages it can read, with the instant always the database's own. merge, check, bring_back_version,
-- ask, answer, reject and the rest are written by the definer functions, which do not need this grant.
revoke insert on nyx.audit_log from nyx_app;
grant insert (user_id, action, place, page_id, proposal_id, detail) on nyx.audit_log to nyx_app;
drop policy audit_insert on nyx.audit_log;
create policy audit_insert on nyx.audit_log for insert to nyx_app
  with check (
    user_id = nyx.me()
    and action in ('read', 'search', 'create', 'delete', 'restore', 'bring_back', 'propose')
    and (page_id is null or exists (select 1 from nyx.pages p where p.id = audit_log.page_id))
    and (proposal_id is null or exists (select 1 from nyx.proposals q where q.id = audit_log.proposal_id)));
