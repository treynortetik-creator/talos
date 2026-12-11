-- Runs as nyx_owner. Two more guards against the app's own session, on top of 034.
--
-- 1. import_ledger_add records a row only when every version the row covers is the run's own. A 'changed' or 'revived' row covers the versions
--    after from_version up to to_version; a 'created' row covers 1 up to to_version. Each of those versions must exist, be written by this person
--    (editor = me), and be written at or after the run's committing_at. The run's own write and the archive right after it (a superseded note)
--    meet that; an edit by anyone else in between does not, so undo can no longer be pointed at another person's version and restore over it.
--    Undo itself is unchanged: a page whose head is not the ledger's to_version is kept ('edited').
-- 2. A finished run (done, cancelled or expired) is frozen for the app: its place, team_id, summary, items, plan_at and expires_at cannot change,
--    and a cancelled or expired run cannot change state (034 already holds done). The app never writes these after the run ends; the definers
--    (undo, the sweep) run as nyx_owner and are not affected.

create or replace function nyx.import_ledger_add(p_import uuid, p_page uuid, p_kind text, p_from int, p_to int) returns void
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
  -- every version the row covers is the run's own: all there, all by this person, all written since the commit began
  if (select pg_catalog.count(*) from nyx.page_versions v where v.page_id = p_page and v.version between first_v and q.version
         and v.editor = me and v.at >= imp.committing_at) <> q.version - first_v + 1 then return; end if;
  if p_kind <> 'created' and not exists (select 1 from nyx.page_versions v where v.page_id = p_page and v.version = p_from and v.at < imp.committing_at) then return; end if;
  if p_kind = 'revived' and not exists (select 1 from nyx.import_pages ip join nyx.imports i on i.id = ip.import_id
                                         where ip.page_id = p_page and ip.archived_version = p_from and i.user_id = me and i.undone_at is not null) then return; end if;
  insert into nyx.import_pages (import_id, page_id, kind, from_version, to_version) values (p_import, p_page, p_kind, p_from, q.version)
  on conflict do nothing;
end
$$;

create or replace function nyx.imports_state_guard() returns trigger
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if current_user <> 'nyx_app' then return new; end if;
  if new.state is distinct from old.state and (new.state in ('committing', 'done') or old.state in ('committing', 'done')) then
    raise exception 'that change of state belongs to the core' using errcode = '42501';
  end if;
  if old.state in ('done', 'cancelled', 'expired')
     and (new.state is distinct from old.state or new.place is distinct from old.place or new.team_id is distinct from old.team_id
          or new.summary is distinct from old.summary or new.items is distinct from old.items or new.plan_at is distinct from old.plan_at
          or new.expires_at is distinct from old.expires_at) then
    raise exception 'a finished import cannot be changed' using errcode = '42501';
  end if;
  return new;
end
$$;
