-- Runs as nyx_owner.

-- 1. Link resolution: one set-based query per page, backed by indexes, capped per page.
create function nyx.lower_aliases(p_aliases text[]) returns text[]
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select coalesce(pg_catalog.array_agg(pg_catalog.lower(a)), '{}'::text[]) from pg_catalog.unnest(p_aliases) a
$$;
create index pages_title_lower_idx on nyx.pages (pg_catalog.lower(title)) where status = 'current' and page_type = 'page';
create index pages_alias_lower_idx on nyx.pages using gin (nyx.lower_aliases(aliases)) where status = 'current' and page_type = 'page';

-- Resolution runs as the owner (the read policy's quals are not leakproof, so under RLS the planner may not use the indexes above),
-- and applies the same read rule as the pages policy itself: Company, the caller's own Mine, the caller's teams. Nothing else is returned.
-- The two definer lookups below do ONLY the index lookup. They never check who may read: they return ids (and the word and kind) for
-- words the caller already has, and nothing else (no title, no text, no place). The caller's own query then joins those ids to nyx.pages
-- as nyx_app, so the pages policy is the one and only read rule, and everything that depends on what the person can see (place order,
-- title before alias, most recent, the cap, totals, "more") is computed after it. They exist because the policy's quals are not
-- leakproof, so under RLS the planner may not use the indexes above for a lookup by title or alias.
create function nyx.link_candidates(p_keys text[]) returns table (page_id uuid, key text, kind text)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select q.id, k.key, 'title'::text from pg_catalog.unnest(p_keys) as k(key)
    join nyx.pages q on pg_catalog.lower(q.title) = k.key and q.status = 'current' and q.page_type = 'page'
   where (select nyx.me()) is not null
  union all
  select q.id, k.key, 'alias'::text from pg_catalog.unnest(p_keys) as k(key)
    join nyx.pages q on nyx.lower_aliases(q.aliases) @> array[k.key] and q.status = 'current' and q.page_type = 'page'
   where (select nyx.me()) is not null
$$;
-- Ids of pages whose body links to any of these (lowercased) words: the GIN overlap on link_targets.
create function nyx.linker_candidates(p_keys text[]) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select l.id from nyx.pages l where (select nyx.me()) is not null and l.link_targets && p_keys and l.status = 'current' and l.page_type = 'page'
$$;

drop function nyx.link_winner(text, uuid, text);

-- Invoker functions: everything below runs as the caller, under the pages policy.
-- One row: how many distinct link targets the body has, and the resolved ones (first p_cap in order of appearance) as [{raw, id}].
drop function nyx.resolve_links(text, text, uuid);
create function nyx.resolve_links(p_body text, p_place text, p_team uuid, p_cap int default 1000) returns table (total int, links jsonb)
  language sql stable set search_path = pg_catalog, nyx, pg_temp as $$
  with raws as (select nyx.link_raws(p_body) as a),
  r as (
    select x.raw, x.n, pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(x.raw, '|', 1), E' \t\r')) as key
      from raws, pg_catalog.unnest(raws.a) with ordinality as x(raw, n) where x.n <= p_cap),
  cand as (
    select r.n, q.id, q.place, q.team_id, case c.kind when 'title' then 0 else 1 end as kind, q.updated_at
      from r
      join nyx.link_candidates((select coalesce(pg_catalog.array_agg(distinct r2.key), '{}') from r r2)) c on c.key = r.key
      join nyx.pages q on q.id = c.page_id),
  best as (
    select distinct on (c.n) c.n, c.id
      from cand c
      where case p_place
              when 'team' then c.place = 'company' or (c.place = 'team' and c.team_id = p_team)
              when 'company' then c.place = 'company'
              else true end
      order by c.n, case c.place when 'mine' then 0 when 'team' then 1 else 2 end, c.kind, c.updated_at desc, c.id)
  select (select pg_catalog.cardinality(a) from raws),
         coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('raw', r.raw, 'id', b.id) order by r.n) from r join best b on b.n = r.n), '[]'::jsonb)
$$;

-- Pages the caller may open whose links resolve to this page. A Mine page is never listed on a shared page.
create or replace function nyx.linked_from(p_id uuid, p_limit int) returns table (id uuid, title text, place text, team_id uuid)
  language sql stable set search_path = pg_catalog, nyx, pg_temp as $$
  with t as (
    select g.id, g.place, array[pg_catalog.lower(g.title)] || nyx.lower_aliases(g.aliases) as keys
      from nyx.pages g where g.id = p_id and g.status = 'current' and g.page_type = 'page'),
  vc as (  -- the readable pages that carry one of the target's words, with the kind of match
    select c.key, c.kind, q.id, q.place, q.team_id, q.updated_at
      from t join nyx.link_candidates(t.keys) c on true join nyx.pages q on q.id = c.page_id),
  l as (
    select p.id, p.title, p.place, p.team_id, p.updated_at, p.link_targets
      from t join nyx.linker_candidates(t.keys) lc(id) on true join nyx.pages p on p.id = lc.id
     where p.id <> t.id and p.status = 'current' and p.page_type = 'page' and p.link_targets && t.keys and (t.place = 'mine' or p.place <> 'mine'))
  select l.id, l.title, l.place, l.team_id
    from l, t
   where exists (
     select 1 from pg_catalog.unnest(l.link_targets) k
      where k = any (t.keys)
        and (select w.id from vc w
              where w.key = k
                and case l.place
                      when 'team' then w.place = 'company' or (w.place = 'team' and w.team_id = l.team_id)
                      when 'company' then w.place = 'company'
                      else true end
              order by case w.place when 'mine' then 0 when 'team' then 1 else 2 end,
                       case w.kind when 'title' then 0 else 1 end, w.updated_at desc, w.id
              limit 1) = t.id)
   order by l.updated_at desc, l.id
   limit p_limit
$$;

revoke execute on function nyx.lower_aliases(text[]), nyx.link_candidates(text[]), nyx.linker_candidates(text[]), nyx.resolve_links(text, text, uuid, int) from public;
grant execute on function nyx.lower_aliases(text[]), nyx.link_candidates(text[]), nyx.linker_candidates(text[]), nyx.resolve_links(text, text, uuid, int) to nyx_app;

-- 2. No setting switches versioning off. "Dates only" is decided from the columns: when only checked_date, review_by, checked_at,
--    checked_by, opened_at (and the derived tsv, updated_at, version) differ, nothing is bumped; any other change always bumps.
create or replace function nyx.pages_before_update() returns trigger
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if (pg_catalog.to_jsonb(new) - 'opened_at' - 'tsv' - 'updated_at' - 'version' - 'checked_date' - 'review_by' - 'checked_at' - 'checked_by')
     is not distinct from (pg_catalog.to_jsonb(old) - 'opened_at' - 'tsv' - 'updated_at' - 'version' - 'checked_date' - 'review_by' - 'checked_at' - 'checked_by') then
    new.version := old.version;
    new.updated_at := old.updated_at;
    return new;
  end if;
  new.version := old.version + 1;
  new.updated_at := pg_catalog.now();
  return new;
end
$$;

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
  insert into nyx.audit_log (user_id, action, place, page_id, detail)
  values (me, 'check', pg.place, pg.id, pg_catalog.jsonb_build_object('version', pg.version));
  return pg_catalog.jsonb_build_object('version', pg.version);
end
$$;
