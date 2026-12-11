-- Runs as nyx_owner. The guard columns of nyx.imports belong to the core, not to the app's own session; and an undo shows its progress.
--
-- 033's guards (import_ledger_add trusts committing_at; import_undo trusts committed_at, undo_started_at, undo_cursor, undo_progress, undone_at) rested on columns
-- nyx_app could write itself (031 granted update on the whole table). Now nyx_app may update only the columns it sets in the ordinary life of an import
-- (state for the steps below, place, team_id, summary, items, plan_at, expires_at, staged_bytes, heartbeat_at). The columns that guard the commit and the
-- undo are written only by the definer functions here, keyed on nyx.me() and the run's owner:
--   import_commit_start(id)            previewed -> committing, stamps committing_at (the claim of a commit)
--   import_commit_finish(id, result)   committing -> done, stores the result, stamps committed_at (the start of the 24 hours)
--   import_commit_giveback(id, to)     committing -> previewed or expired (a commit that could not finish)
--   import_undo                        as in 033, and it counts the pages it has handled (undo_progress.processed)
-- A trigger refuses the app any change of state into or out of committing or done, so the guards cannot be reached by a plain update either.
revoke update on nyx.imports from nyx_app;
grant update (state, place, team_id, summary, items, plan_at, expires_at, staged_bytes, heartbeat_at) on nyx.imports to nyx_app;

-- The same holds for INSERT: 031 granted the whole row. A run is born 'uploading' with the columns an upload names; the guard columns (committing_at,
-- committed_at, undo_started_at, undone_at, undo_cursor, undo_progress), result, summary and items cannot be inserted by the app, and the state is checked.
revoke insert on nyx.imports from nyx_app;
grant insert (id, user_id, place, team_id, state, reserved_bytes) on nyx.imports to nyx_app;

create function nyx.imports_insert_guard() returns trigger
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if current_user = 'nyx_app' and (new.state <> 'uploading' or new.committing_at is not null or new.committed_at is not null
     or new.undo_started_at is not null or new.undone_at is not null or new.undo_cursor is not null or new.undo_progress is not null
     or new.result is not null) then
    raise exception 'a new import starts as uploading' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger imports_insert_guard before insert on nyx.imports for each row execute function nyx.imports_insert_guard();

create function nyx.imports_state_guard() returns trigger
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if new.state is distinct from old.state and current_user = 'nyx_app'
     and (new.state in ('committing', 'done') or old.state in ('committing', 'done')) then
    raise exception 'that change of state belongs to the core' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger imports_state_guard before update on nyx.imports for each row execute function nyx.imports_state_guard();

create function nyx.import_commit_start(p_id uuid) returns table (id uuid, summary jsonb)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if nyx.me() is null then return; end if;
  return query update nyx.imports i set state = 'committing', heartbeat_at = pg_catalog.now(), committing_at = pg_catalog.now()
    where i.id = p_id and i.user_id = nyx.me() and i.state = 'previewed' and i.expires_at > pg_catalog.now() returning i.id, i.summary;
end
$$;

create function nyx.import_commit_finish(p_id uuid, p_result jsonb) returns boolean
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare n int;
begin
  if nyx.me() is null then return false; end if;
  update nyx.imports set state = 'done', result = p_result, committed_at = pg_catalog.date_trunc('second', nyx.now())
   where id = p_id and user_id = nyx.me() and state = 'committing';
  get diagnostics n = row_count;
  return n = 1;
end
$$;

create function nyx.import_commit_giveback(p_id uuid, p_to text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare n int;
begin
  if nyx.me() is null or p_to not in ('previewed', 'expired') then return false; end if;
  update nyx.imports set state = p_to where id = p_id and user_id = nyx.me() and state = 'committing';
  get diagnostics n = row_count;
  return n = 1;
end
$$;

create or replace function nyx.import_undo(p_id uuid, p_today date, p_limit int default 200) returns jsonb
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
  prog := coalesce(imp.undo_progress, pg_catalog.jsonb_build_object('archived', 0, 'restored', 0, 'kept', '[]'::jsonb, 'processed', 0,
                   'total', (select pg_catalog.count(*) from nyx.import_pages where import_id = p_id)));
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
  prog := pg_catalog.jsonb_build_object('archived', n_archived, 'restored', n_restored, 'kept', kept, 'processed', coalesce((imp.undo_progress ->> 'processed')::int, 0) + n, 'total', prog -> 'total');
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
revoke execute on function nyx.import_commit_start(uuid), nyx.import_commit_finish(uuid, jsonb), nyx.import_commit_giveback(uuid, text) from public;
grant execute on function nyx.import_commit_start(uuid), nyx.import_commit_finish(uuid, jsonb), nyx.import_commit_giveback(uuid, text) to nyx_app;
