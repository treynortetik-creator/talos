-- Runs as nyx_owner. Deleting a Mine page: archived and stamped; gone for good 30 days later.

alter table nyx.pages add column deleted_at timestamptz;
-- Only an archived page can be marked deleted. A page archived by any other path has deleted_at null and is never purged.
alter table nyx.pages add constraint pages_deleted_is_archived check (deleted_at is null or status = 'archived');
create index pages_deleted_idx on nyx.pages (deleted_at) where deleted_at is not null;

-- The purge. nyx.purge_deleted(p_before) is the owner's form (the admin command runs it as nyx_owner, with its own clock): it removes Mine pages
-- deleted before p_before with everything about them: versions, proposals, embeddings (nyx.page_embeddings, when that table exists; a later
-- table that points at pages must be added here too), and the page's title in the stored result of a run. The audit keeps one 'purged' row
-- with the page id only. Rows are locked first, so two purges at once, or a bring_back racing the purge, never act on the same page twice
-- and a page brought back is never removed. Returns how many pages went. nyx_app cannot call it: it gets purge_deleted_due() below.
create function nyx.purge_deleted(p_before timestamptz) returns int
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
declare
  ids uuid[];
  idt text[];
  gone uuid[];
begin
  select coalesce(pg_catalog.array_agg(s.id), '{}') into ids from (
    select p.id from nyx.pages p
     where p.deleted_at is not null and p.deleted_at < p_before and p.status = 'archived' and p.place = 'mine' and p.page_type = 'page'
       for update of p) s;
  if pg_catalog.cardinality(ids) = 0 then return 0; end if;
  idt := array(select x::text from pg_catalog.unnest(ids) x);

  delete from nyx.proposals where page_id = any (ids);
  delete from nyx.page_versions where page_id = any (ids);
  if pg_catalog.to_regclass('nyx.page_embeddings') is not null then
    execute 'delete from nyx.page_embeddings where page_id = any ($1)' using ids;
  end if;
  -- A saved run remembers the titles it saved: drop the purged pages from that answer.
  update nyx.runs r set result = pg_catalog.jsonb_set(r.result, '{pages}', coalesce(
      (select pg_catalog.jsonb_agg(e) from pg_catalog.jsonb_array_elements(r.result -> 'pages') e where not ((e ->> 'id') = any (idt))), '[]'::jsonb))
   where pg_catalog.jsonb_typeof(r.result -> 'pages') = 'array'
     and exists (select 1 from pg_catalog.jsonb_array_elements(r.result -> 'pages') e where (e ->> 'id') = any (idt));
  with d as (
    delete from nyx.pages where id = any (ids) and deleted_at is not null and deleted_at < p_before returning id)
  select coalesce(pg_catalog.array_agg(d.id), '{}') into gone from d;
  insert into nyx.audit_log (user_id, action, page_id, detail)
  select '00000000-0000-0000-0000-0000000000ad', 'purged', x, '{}' from pg_catalog.unnest(gone) x;
  return pg_catalog.cardinality(gone);
end
$$;
revoke execute on function nyx.purge_deleted(timestamptz) from public, nyx_app;

-- What the server's daily timer calls: the cutoff is the database's own clock minus 30 days, so no caller can pick it.
create function nyx.purge_deleted_due() returns int
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select nyx.purge_deleted(pg_catalog.now() - interval '30 days')
$$;
revoke execute on function nyx.purge_deleted_due() from public;
grant execute on function nyx.purge_deleted_due() to nyx_app;
