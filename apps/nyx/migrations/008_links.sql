-- Runs as nyx_owner. Page links: [[Title]] and [[Title|words]] in the body. The body is never rewritten.
alter table nyx.pages add column link_targets text[] not null default '{}';

-- The distinct, lowercased, trimmed link titles in a body.
create function nyx.link_keys(p_body text) returns text[]
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select coalesce(pg_catalog.array_agg(distinct k) filter (where k <> ''), '{}'::text[]) from (
    select pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(m[1], '|', 1), E' \t\r')) as k
      from pg_catalog.regexp_matches(coalesce(p_body, ''), '\[\[([^\[\]\n]+)\]\]', 'g') as m) s
$$;

-- The distinct raw texts between the brackets, in order of first appearance (only those with a non-empty title).
create function nyx.link_raws(p_body text) returns text[]
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select coalesce(pg_catalog.array_agg(raw order by first_at), '{}'::text[]) from (
    select m[1] as raw, min(n) as first_at from (
      select m, row_number() over () as n from pg_catalog.regexp_matches(coalesce(p_body, ''), '\[\[([^\[\]\n]+)\]\]', 'g') as m) x
     where pg_catalog.btrim(pg_catalog.split_part(m[1], '|', 1), E' \t\r') <> ''
     group by m[1]) y
$$;

-- Fills link_targets, and keeps an old title as an alias when the title changes (unless another page in the same place has that name).
create function nyx.pages_links_aliases() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  new.link_targets := nyx.link_keys(new.body);
  if tg_op = 'UPDATE' and new.title is distinct from old.title and pg_catalog.btrim(old.title) <> ''
     and new.page_type = 'page' and cardinality(new.aliases) < 20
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
-- Named so it fires after pages_before_update (alphabetical): the version bump is decided on what the person changed.
create trigger pages_links_aliases before insert or update on nyx.pages
  for each row execute function nyx.pages_links_aliases();

-- Backfill without touching versions, history or times.
alter table nyx.pages disable trigger pages_before_update;
alter table nyx.pages disable trigger pages_snapshot;
update nyx.pages set link_targets = nyx.link_keys(body);
alter table nyx.pages enable trigger pages_before_update;
alter table nyx.pages enable trigger pages_snapshot;

create index pages_link_targets_idx on nyx.pages using gin (link_targets);

-- Resolution (invoker functions: pages RLS decides what the caller may open, so "no such page" and "not yours" look the same).
-- Nearest place first, then a current title before an alias, then the most recently updated page.
--   written on a team page: that team, then Company;   on a Company page: Company only;   on a Mine page: Mine, the caller's teams, Company.
create function nyx.link_winner(p_src_place text, p_src_team uuid, p_key text) returns uuid
  language sql stable set search_path = pg_catalog, nyx, pg_temp as $$
  select q.id from nyx.pages q
   where q.status = 'current' and q.page_type = 'page'
     and (pg_catalog.lower(q.title) = p_key or p_key = any (select pg_catalog.lower(a) from pg_catalog.unnest(q.aliases) a))
     and case p_src_place
           when 'team' then (q.place = 'team' and q.team_id = p_src_team) or q.place = 'company'
           when 'company' then q.place = 'company'
           else true end
   order by case q.place when 'mine' then 0 when 'team' then 1 else 2 end,
            case when pg_catalog.lower(q.title) = p_key then 0 else 1 end,
            q.updated_at desc, q.id
   limit 1
$$;

create function nyx.resolve_links(p_body text, p_place text, p_team uuid) returns table (raw text, id uuid)
  language sql stable set search_path = pg_catalog, nyx, pg_temp as $$
  select r.raw, w.id
    from pg_catalog.unnest(nyx.link_raws(p_body)) with ordinality as r(raw, n)
    cross join lateral (select nyx.link_winner(p_place, p_team,
      pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(r.raw, '|', 1), E' \t\r'))) as id) w
   where w.id is not null
   order by r.n
$$;

-- Pages the caller may open whose links resolve to this page. A Mine page is never listed on a shared page.
create function nyx.linked_from(p_id uuid, p_limit int) returns table (id uuid, title text, place text, team_id uuid)
  language sql stable set search_path = pg_catalog, nyx, pg_temp as $$
  with t as (
    select g.id, g.place, array[pg_catalog.lower(g.title)] || coalesce((select pg_catalog.array_agg(pg_catalog.lower(a)) from pg_catalog.unnest(g.aliases) a), '{}') as keys
      from nyx.pages g where g.id = p_id and g.status = 'current' and g.page_type = 'page')
  select l.id, l.title, l.place, l.team_id
    from nyx.pages l, t
   where l.id <> t.id and l.status = 'current' and l.page_type = 'page' and l.link_targets && t.keys
     and (t.place = 'mine' or l.place <> 'mine')
     and exists (select 1 from pg_catalog.unnest(l.link_targets) k where k = any (t.keys) and nyx.link_winner(l.place, l.team_id, k) = t.id)
   order by l.updated_at desc, l.id
   limit p_limit
$$;

revoke execute on function nyx.link_keys(text), nyx.link_raws(text), nyx.pages_links_aliases(), nyx.link_winner(text, uuid, text),
  nyx.resolve_links(text, text, uuid), nyx.linked_from(uuid, int) from public;
grant execute on function nyx.link_keys(text), nyx.link_raws(text), nyx.link_winner(text, uuid, text),
  nyx.resolve_links(text, text, uuid), nyx.linked_from(uuid, int) to nyx_app;
