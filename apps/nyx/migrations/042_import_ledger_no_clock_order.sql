-- Runs as nyx_owner. import_ledger_add (035) decided which versions are a run's own, and which came before it, by comparing time stamps (page_versions.at,
-- imports.committing_at) taken in different transactions. When the wall clock steps back (a time sync on a loaded host), either between two runs or inside
-- one, a row is dropped without a word and undo of that run restores or archives nothing for the page. The order is now a SEQUENCE, which never goes back:
--   page_versions.seq        bigint, default nextval('nyx.page_versions_seq'): every version gets the next number when it is written.
--   imports.committing_seq   nextval of the same sequence, taken by import_commit_start next to committing_at: a version with a bigger seq was written
--                            after the commit began, a smaller one before it.
-- import_ledger_add (same signature, so the grants of 033 stay) compares seq for all three checks: the run's first version and every version after it
-- (seq > committing_seq), and the version before the first (seq < committing_seq). The author, kind and via checks are unchanged.
-- Existing rows: versions are numbered once, in the order of (at, page_id, version), which is the best order there is. An import that is already
-- committing (or older) has no committing_seq: for such a run import_ledger_add keeps judging by time stamps, exactly as 035 did, so a run in flight
-- during the deploy finishes as before. A run started after this migration always has a committing_seq. The migration can be run again.

alter table nyx.page_versions add column if not exists seq bigint;
alter table nyx.imports add column if not exists committing_seq bigint;
create sequence if not exists nyx.page_versions_seq;

update nyx.page_versions v set seq = s.n + (select coalesce(max(m.seq), 0) from nyx.page_versions m)
  from (select page_id, version, row_number() over (order by at, page_id, version) as n from nyx.page_versions where seq is null) s
 where v.page_id = s.page_id and v.version = s.version and v.seq is null;
select pg_catalog.setval('nyx.page_versions_seq', greatest((select coalesce(max(seq), 0) from nyx.page_versions), (select last_value from nyx.page_versions_seq)));
alter table nyx.page_versions alter column seq set default nextval('nyx.page_versions_seq');
alter table nyx.page_versions alter column seq set not null;

create or replace function nyx.import_commit_start(p_id uuid) returns table (id uuid, summary jsonb)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if nyx.me() is null then return; end if;
  return query update nyx.imports i set state = 'committing', heartbeat_at = pg_catalog.now(), committing_at = pg_catalog.now(),
                                        committing_seq = pg_catalog.nextval('nyx.page_versions_seq')
    where i.id = p_id and i.user_id = nyx.me() and i.state = 'previewed' and i.expires_at > pg_catalog.now() returning i.id, i.summary;
end
$$;

create or replace function nyx.import_ledger_add(p_import uuid, p_page uuid, p_kind text, p_from int, p_to int) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  imp nyx.imports%rowtype;
  q nyx.pages%rowtype;
  first_v int;
  by_seq boolean;
begin
  if me is null or p_kind not in ('created', 'changed', 'revived') or (p_kind = 'created') is distinct from (p_from is null) then return; end if;
  select * into imp from nyx.imports where id = p_import and user_id = me and state = 'committing' and committing_at is not null;
  if not found then return; end if;
  by_seq := imp.committing_seq is not null; -- false only for a run that began committing before this migration
  select * into q from nyx.pages where id = p_page and place = imp.place and team_id is not distinct from imp.team_id and (imp.place <> 'mine' or owner_user = me);
  if not found or q.version is distinct from p_to then return; end if; -- the caller says what it saw; the page must still be there
  first_v := case when p_kind = 'created' then 1 else p_from + 1 end;
  if first_v > q.version then return; end if;
  -- the run's own write: an import version by this person, written after the commit began
  if not exists (select 1 from nyx.page_versions v where v.page_id = p_page and v.version = first_v and v.kind = 'import' and v.via = 'import'
                    and v.editor = me and case when by_seq then v.seq > imp.committing_seq else v.at >= imp.committing_at end) then return; end if;
  -- every version the row covers is the run's own: all there, all by this person, all written since the commit began
  if (select pg_catalog.count(*) from nyx.page_versions v where v.page_id = p_page and v.version between first_v and q.version
         and v.editor = me and case when by_seq then v.seq > imp.committing_seq else v.at >= imp.committing_at end) <> q.version - first_v + 1 then return; end if;
  -- the version before the run's first, the text an undo gives back, was written before the commit began
  if p_kind <> 'created' and not exists (select 1 from nyx.page_versions v where v.page_id = p_page and v.version = p_from
                                          and case when by_seq then v.seq < imp.committing_seq else v.at < imp.committing_at end) then return; end if;
  if p_kind = 'revived' and not exists (select 1 from nyx.import_pages ip join nyx.imports i on i.id = ip.import_id
                                         where ip.page_id = p_page and ip.archived_version = p_from and i.user_id = me and i.undone_at is not null) then return; end if;
  insert into nyx.import_pages (import_id, page_id, kind, from_version, to_version) values (p_import, p_page, p_kind, p_from, q.version)
  on conflict do nothing;
end
$$;
