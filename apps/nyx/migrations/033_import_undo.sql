-- Runs as nyx_owner. Undo an import within 24 hours of its commit (POST /api/imports/:id/undo).
--
-- nyx.import_pages is the ledger of what a run wrote: for each page, whether the run created it, changed it, or revived it (brought back a page that an
-- earlier undo had put away), the version the page was at before the write (from_version: changed and revived), and the version it was at when the run
-- had written it (to_version, read here, in the same transaction as the write: never taken from the caller). Nobody but the functions below touches it
-- (no policy, no grant). import_ledger_add records a row only when History shows the write: the page is in the run's place, the first version the run
-- wrote (1 for created, from_version + 1 otherwise) is an import version by this person written after the run began committing, and the version before
-- it was written earlier. A row for any other page, or for a page someone else wrote to, is not recorded. The ledger holds no text.
--
-- nyx.import_undo(p_id, p_today, p_limit): one BATCH of an undo, one transaction, at most p_limit pages (the app calls it until it says done: an
-- undo of thousands of pages is not one statement). The first call checks the rules (committed, within 24 hours, a curator of a shared place) and starts
-- the undo (undo_started_at); every later call carries on from undo_cursor, so a stop between batches (or a failed batch, which rolls back whole) is
-- resumed by calling again, never redoing a page and never half-doing one. The window is only checked at the start; a resumed undo may finish after it.
-- Pages go in page_id order and the import row is locked first, so two callers take turns. A page the import CREATED or REVIVED is archived (Mine the way
-- delete does it, with deleted_at; a shared page just archived), and the version it was archived at is kept (archived_version), so that importing the
-- same folder again can bring it back (and only while nothing else has touched it). A page the import CHANGED gets its earlier version back as a NEW
-- version (History: kind restore, via import, brought_back_from), made current again when the import had also archived it (a superseded note). It is KEPT,
-- untouched, with a reason, when it is no longer at the version the import left it at (edited), has a check since (checked), is archived or deleted since
-- (not_current), is no longer in the run's place (place_changed) or its earlier version is gone (no_version).
-- LOCKS: the import row, then page rows one by one `for update` in id order. Merge, bring back, delete, restore and purge lock a single page, so they cannot
-- make a circle with this. A writer that holds TWO pages in the other order (another import commit of the same folder writes a chunk of pages in one
-- transaction) can: Postgres then ends one of the two with 40P01 and the app retries the batch a few times, then answers 503 busy.
-- Answers counts and ids only; at the end one audit row 'import_undo' (the import id, the place kind and id, counts).
--   NX404 no such import (or not yours)   NX403 a shared place and the caller is no longer a curator there
--   NX409 hint: not_done | too_late (only at the start)
--   an undone import answers {done: true, already: true} with the stored result, and changes nothing.
alter table nyx.imports add column committing_at timestamptz;
alter table nyx.imports add column committed_at timestamptz;
alter table nyx.imports add column undo_started_at timestamptz;
alter table nyx.imports add column undo_cursor uuid;
alter table nyx.imports add column undo_progress jsonb;
alter table nyx.imports add column undone_at timestamptz;
alter table nyx.imports add column undo_result jsonb;
-- (A run committed before this migration has no committed_at and no ledger: it cannot be undone.)

create table nyx.import_pages (
  import_id uuid not null references nyx.imports (id) on delete cascade,
  page_id uuid not null references nyx.pages (id) on delete cascade,
  kind text not null check (kind in ('created', 'changed', 'revived')),
  from_version int,
  to_version int not null,
  archived_version int, -- set when an undo of this run put the page away: the page's version right after that
  primary key (import_id, page_id),
  constraint import_pages_shape check ((kind = 'created') = (from_version is null))
);
create index import_pages_page_idx on nyx.import_pages (page_id);
alter table nyx.import_pages enable row level security; alter table nyx.import_pages force row level security;
-- no policy and no grant for nyx_app: only the definer functions read or write this table.

create function nyx.import_ledger_add(p_import uuid, p_page uuid, p_kind text, p_from int, p_to int) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  imp nyx.imports%rowtype;
  q nyx.pages%rowtype;
  first_v int;
begin
  if me is null or p_kind not in ('created', 'changed', 'revived') or (p_kind = 'created') is distinct from (p_from is null) then return; end if;
  select * into imp from nyx.imports where id = p_import and user_id = me and state = 'committing' and committing_at is not null;
  if not found then return; end if;
  select * into q from nyx.pages where id = p_page and place = imp.place and team_id is not distinct from imp.team_id and (imp.place <> 'mine' or owner_user = me);
  if not found or q.version is distinct from p_to then return; end if; -- the caller says what it saw; the page must still be there
  first_v := case when p_kind = 'created' then 1 else p_from + 1 end;
  if first_v > q.version then return; end if;
  -- the run's own write: an import version by this person, written after the commit began; the version before it, earlier
  if not exists (select 1 from nyx.page_versions v where v.page_id = p_page and v.version = first_v and v.kind = 'import' and v.via = 'import'
                    and v.editor = me and v.at >= imp.committing_at) then return; end if;
  if p_kind <> 'created' and not exists (select 1 from nyx.page_versions v where v.page_id = p_page and v.version = p_from and v.at < imp.committing_at) then return; end if;
  if p_kind = 'revived' and not exists (select 1 from nyx.import_pages ip join nyx.imports i on i.id = ip.import_id
                                         where ip.page_id = p_page and ip.archived_version = p_from and i.user_id = me and i.undone_at is not null) then return; end if;
  insert into nyx.import_pages (import_id, page_id, kind, from_version, to_version) values (p_import, p_page, p_kind, p_from, q.version)
  on conflict do nothing;
end
$$;

-- The pages (of those given) that this person's undo put away and that nobody has touched since: an import of the same folder may bring them back.
create function nyx.import_revivable(p_pages uuid[]) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select distinct ip.page_id from nyx.import_pages ip
    join nyx.imports i on i.id = ip.import_id and i.user_id = nyx.me() and i.undone_at is not null
    join nyx.pages q on q.id = ip.page_id and q.status = 'archived' and q.version = ip.archived_version
   where ip.page_id = any (p_pages) and nyx.me() is not null
$$;

-- When a restore changes the title, the trigger keeps the old title as an alias. An undo sets the aliases it means (nyx.undo_aliases): no new alias.
create or replace function nyx.pages_links_aliases() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  new.link_targets := nyx.link_keys(new.body);
  if tg_op = 'UPDATE' and new.title is distinct from old.title and pg_catalog.btrim(old.title) <> ''
     and new.page_type = 'page' and cardinality(new.aliases) < 20
     and coalesce(pg_catalog.current_setting('nyx.undo_aliases', true), '') <> '1'
     and pg_catalog.lower(old.title) <> pg_catalog.lower(new.title)
     and not (pg_catalog.lower(old.title) = any (select pg_catalog.lower(a) from pg_catalog.unnest(new.aliases) a))
     and not exists (
       select 1 from nyx.pages q
        where q.id <> new.id and q.status = 'current' and q.page_type = 'page' and q.place = new.place
          and q.team_id is not distinct from new.team_id
          and (new.place <> 'mine' or q.owner_user = new.owner_user)
          and (pg_catalog.lower(q.title) = pg_catalog.lower(old.title)
               or pg_catalog.lower(old.title) = any (select pg_catalog.lower(a) from pg_catalog.unnest(q.aliases) a))) then
    new.aliases := new.aliases || old.title;
  end if;
  return new;
end
$$;

create function nyx.import_undo(p_id uuid, p_today date, p_limit int default 200) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  imp nyx.imports%rowtype;
  r record;
  pg nyx.pages%rowtype;
  snap jsonb;
  s_aliases text[];
  rb date;
  newv int;
  av int;
  shared boolean;
  prog jsonb;
  n int := 0;
  last_id uuid;
  n_archived int;
  n_restored int;
  kept jsonb;
  via0 text := coalesce(pg_catalog.current_setting('nyx.v_via', true), '');
  answer jsonb;
  why text;
begin
  if me is null then raise exception 'not allowed' using errcode = 'NX403'; end if;
  select * into imp from nyx.imports where id = p_id and user_id = me for update;
  if not found then raise exception 'import not found' using errcode = 'NX404'; end if;
  if imp.undone_at is not null then
    return pg_catalog.jsonb_build_object('done', true, 'already', true) || coalesce(imp.undo_result, '{}'::jsonb);
  end if;
  if imp.undo_started_at is null then
    if imp.state <> 'done' then raise exception 'not committed' using errcode = 'NX409', hint = 'not_done'; end if;
    if imp.committed_at is null or not (nyx.now() < imp.committed_at + interval '24 hours') then raise exception 'too late' using errcode = 'NX409', hint = 'too_late'; end if;
  end if;
  if imp.place <> 'mine' and not nyx.is_curator(case when imp.place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else imp.team_id end) then
    raise exception 'only a curator of that place can undo this' using errcode = 'NX403';
  end if;
  shared := imp.place <> 'mine';
  prog := coalesce(imp.undo_progress, '{"archived": 0, "restored": 0, "kept": []}'::jsonb);
  n_archived := (prog ->> 'archived')::int; n_restored := (prog ->> 'restored')::int; kept := prog -> 'kept';
  for r in select * from nyx.import_pages where import_id = p_id and (imp.undo_cursor is null or page_id > imp.undo_cursor) order by page_id limit greatest(p_limit, 1) loop
    n := n + 1; last_id := r.page_id;
    select * into pg from nyx.pages where id = r.page_id for update;
    if not found then continue; end if; -- gone for good
    why := null;
    if pg.place <> imp.place or pg.team_id is distinct from imp.team_id or (not shared and pg.owner_user <> me) then why := 'place_changed';
    elsif pg.status <> 'current' then
      if pg.version = r.to_version and r.kind = 'changed' then why := null; -- archived by the import itself (a superseded note): it comes back as it was
      elsif pg.version = r.to_version then continue; -- created (or revived) and archived by the import itself: nothing to undo
      else why := 'not_current'; end if;
    elsif pg.version <> r.to_version then why := 'edited';
    elsif exists (select 1 from nyx.page_checks k where k.page_id = pg.id and k.version >= r.to_version) then why := 'checked';
    end if;
    if why is null and r.kind = 'changed' then
      select v.snapshot into snap from nyx.page_versions v where v.page_id = pg.id and v.version = r.from_version;
      if not found then why := 'no_version'; end if;
    end if;
    if why is not null then
      kept := kept || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('id', pg.id, 'reason', why));
      continue;
    end if;
    if r.kind in ('created', 'revived') then
      perform pg_catalog.set_config('nyx.v_kind', 'edit', true);
      perform pg_catalog.set_config('nyx.v_via', 'import', true);
      update nyx.pages set status = 'archived', deleted_at = case when pg.place = 'mine' then pg_catalog.now() end where id = pg.id returning version into av;
      update nyx.import_pages set archived_version = av where import_id = p_id and page_id = pg.id;
      n_archived := n_archived + 1;
    else
      s_aliases := coalesce((select pg_catalog.array_agg(a.x order by a.i) from pg_catalog.jsonb_array_elements_text(snap -> 'aliases') with ordinality a(x, i)), '{}');
      -- the dates the way bring_back_version sets them: checked today; a past review date moves on 180 days
      rb := case when (snap ->> 'review_by')::date < p_today then p_today + 180 else (snap ->> 'review_by')::date end;
      perform pg_catalog.set_config('nyx.v_kind', 'restore', true);
      perform pg_catalog.set_config('nyx.v_via', 'import', true);
      perform pg_catalog.set_config('nyx.undo_aliases', '1', true);
      update nyx.pages set
        status = 'current', deleted_at = null,
        title = snap ->> 'title', one_line = snap ->> 'one_line', aliases = s_aliases, body = snap ->> 'body', section = snap ->> 'section',
        source = snap ->> 'source', link = snap ->> 'link', source_date = (snap ->> 'source_date')::date, review_by = rb, checked_date = p_today
       where id = pg.id returning version into newv;
      perform pg_catalog.set_config('nyx.undo_aliases', '', true);
      update nyx.page_versions set brought_back_from = r.from_version,
             suggested_by = case when shared then me end, approved_by = case when shared then me end, self_approved = shared,
             owner_notified_at = case when shared and pg.owner_user is not null and pg.owner_user <> me then pg_catalog.now() end
       where page_id = pg.id and version = newv;
      n_restored := n_restored + 1;
    end if;
  end loop;
  perform pg_catalog.set_config('nyx.v_kind', '', true);
  perform pg_catalog.set_config('nyx.v_via', via0, true);
  prog := pg_catalog.jsonb_build_object('archived', n_archived, 'restored', n_restored, 'kept', kept);
  if n >= greatest(p_limit, 1) then
    update nyx.imports set undo_started_at = coalesce(undo_started_at, nyx.now()), undo_cursor = last_id, undo_progress = prog where id = p_id;
    return pg_catalog.jsonb_build_object('done', false);
  end if;
  answer := pg_catalog.jsonb_build_object('archived', n_archived, 'restored', n_restored, 'kept_edited', pg_catalog.jsonb_array_length(kept),
            'kept_ids', coalesce((select pg_catalog.jsonb_agg(k -> 'id') from pg_catalog.jsonb_array_elements(kept) k), '[]'::jsonb), 'kept', kept);
  update nyx.imports set undo_started_at = coalesce(undo_started_at, nyx.now()), undo_cursor = last_id, undo_progress = prog, undone_at = nyx.now(), undo_result = answer where id = p_id;
  insert into nyx.audit_log (user_id, action, place, page_id, detail)
  values (me, 'import_undo', imp.place, null,
          pg_catalog.jsonb_build_object('import_id', p_id, 'place', imp.place, 'team_id', imp.team_id, 'archived', n_archived, 'restored', n_restored,
                                        'kept_edited', pg_catalog.jsonb_array_length(kept)));
  return pg_catalog.jsonb_build_object('done', true, 'already', false) || answer;
end
$$;

-- A shared page this person's undo put away can be brought back by an import of the same folder (p_kind 'revive'); see import_revivable.
create or replace function nyx.import_shared_write(p_kind text, p_place text, p_team uuid, p_source_id text, p_title text, p_one_line text, p_aliases text[],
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
  if p_kind not in ('create', 'update', 'revive') then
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
  elsif p_kind = 'revive' then
    -- A page this person's undo put away (and nobody has touched since) comes back with the new text, as a new version of kind import.
    select q.id into pid from nyx.pages q
     where q.place = p_place and q.team_id is not distinct from tgt and q.source_kind = 'wiki' and q.source_id = p_source_id
       and q.status = 'archived' and q.version = p_expect_version and q.owner_user = me
       and exists (select 1 from nyx.import_pages ip join nyx.imports i on i.id = ip.import_id
                    where ip.page_id = q.id and ip.archived_version = q.version and i.user_id = me and i.undone_at is not null) for update;
    if pid is null then return; end if;
    perform pg_catalog.set_config('nyx.v_kind', 'import', true);
    perform pg_catalog.set_config('nyx.v_via', 'import', true);
    update nyx.pages q set status = 'current', deleted_at = null, title = p_title, one_line = coalesce(p_one_line, q.one_line), aliases = coalesce(p_aliases, q.aliases), body = p_body,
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

revoke execute on function nyx.import_ledger_add(uuid, uuid, text, int, int), nyx.import_revivable(uuid[]), nyx.import_undo(uuid, date, int) from public;
grant execute on function nyx.import_ledger_add(uuid, uuid, text, int, int), nyx.import_revivable(uuid[]), nyx.import_undo(uuid, date, int) to nyx_app;
