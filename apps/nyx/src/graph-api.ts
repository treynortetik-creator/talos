import { ApiError, COMPANY_TEAM, Fields, UUID_RE, notFound } from './http.ts';
import { placeRef, review, type Ctx } from './shape.ts';

/** The most nodes one answer carries (also the default), and the most edges. */
export const GRAPH_MAX_NODES = 2000;
export const GRAPH_MAX_EDGES = 10_000;
/** The same per-page cap resolve_links uses: the first this many distinct link texts of a page are resolved. */
const LINK_CAP = 1000;
/** One graph call may run this long (set on the transaction through withUser). */
export const GRAPH_TIMEOUT_MS = 2000;
/** Bounds on what one call reads: more than this and the answer is 422 too_large at once, with the counts. */
export const GRAPH_MAX_PAGES = 10_000;
export const GRAPH_MAX_WORDS = 50_000;
export const GRAPH_MAX_LONG_BYTES = 5_000_000; // text of pages of 5,000 bytes or more, which are read link by link

/**
 * GET /api/graph?place=mine|team:<uuid>|company&limit=
 * Titles and ids only, never page text. Who may be seen is the pages policy's decision (this runs as the caller); nothing here copies it.
 * An edge is what resolve_links gives for the source page (place order, title before alias, most recent), worked out for every page at once
 * from the same link_candidates lookup, and kept only when both ends are in the answer.
 */
// Single instance only: the one-call-at-a-time rule (inFlight in api.ts) lives in this process's memory, so a second server instance would allow one per instance.
export async function getGraph(ctx: Ctx, q: URLSearchParams) {
  const { c } = ctx;
  const f = new Fields();
  let place: 'mine' | 'team' | 'company' | null = null; let teamId: string | null = null;
  const pv = q.get('place');
  if (pv !== null) {
    if (pv === 'mine' || pv === 'company') place = pv;
    else if (pv === `team:${COMPANY_TEAM}`) place = 'company'; // as places/:id: the Company's id names the Company
    else if (pv.startsWith('team:') && UUID_RE.test(pv.slice(5))) { place = 'team'; teamId = pv.slice(5); }
    else f.add('place', 'bad_format', 'place must be mine, company or team:<id>.');
  }
  let limit = GRAPH_MAX_NODES;
  const lv = q.get('limit');
  if (lv !== null) {
    if (!/^\d{1,6}$/.test(lv) || +lv < 1 || +lv > GRAPH_MAX_NODES) f.add('limit', 'bad_format', `limit must be a whole number from 1 to ${GRAPH_MAX_NODES}.`);
    else limit = +lv;
  }
  f.done();
  // A team the caller is not in is 404, the same as places/:id.
  if (teamId && !(await c.query('select 1 from nyx.team_members where team_id = $1 and user_id = $2', [teamId, ctx.me])).rowCount) throw notFound();

  // Under the caps a call fits in the timeout; hitting it anyway means the database is busy, which is not the caller's size.
  const slow = () => new ApiError(503, 'graph_slow', 'Try again in a moment.', {}, { 'retry-after': '5' });
  const scope = `p.status = 'current' and p.page_type = 'page' and ($1::text is null or p.place = $1) and ($2::uuid is null or p.team_id = $2)`;
  // Bound the input first (cheap: counts of what the caller may read; octet_length is the stored size, so no body is read to take it). The cost of the answer grows with these, whatever limit says.
  const size = (await c.query(
    `select count(*)::int as pages, coalesce(sum(pg_catalog.cardinality(p.link_targets)), 0)::bigint as words,
            coalesce(sum(pg_catalog.octet_length(p.body)) filter (where pg_catalog.octet_length(p.body) >= 5000), 0)::bigint as long_bytes
       from nyx.pages p where ${scope}`, [place, teamId]).catch((e) => { throw (e as { code?: string }).code === '57014' ? slow() : e; })).rows[0];
  const counts = { pages: size.pages as number, link_words: Number(size.words) };
  const tooLarge = () => new ApiError(422, 'too_large', 'There is too much here to draw as one graph. Ask for one place at a time.', { counts, max: { pages: GRAPH_MAX_PAGES, link_words: GRAPH_MAX_WORDS } });
  if (counts.pages > GRAPH_MAX_PAGES || counts.link_words > GRAPH_MAX_WORDS || Number(size.long_bytes) > GRAPH_MAX_LONG_BYTES)
    throw tooLarge();

  const r = (await c.query(
    `with s as (
       select p.id, p.title, p.place, p.team_id, p.section, p.review_by, p.body, p.link_targets
         from nyx.pages p
        where p.status = 'current' and p.page_type = 'page'
          and ($1::text is null or p.place = $1) and ($2::uuid is null or p.team_id = $2)),
     w as (  -- every distinct link word of every page, the page's own place and team with it
       -- link_targets already holds the lowercased words. resolve_links looks only at the first ${LINK_CAP} distinct link texts of a page, and a page
       -- shorter than 5,000 characters cannot have more than that (each text takes at least 5), so only a longer page is read the exact way.
       select s.id as sid, s.place as splace, s.team_id as steam, k as key
         from s cross join lateral pg_catalog.unnest(s.link_targets) as k where pg_catalog.length(s.body) < 5000
       union
       select s.id, s.place, s.team_id,
              pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(x.raw, '|', 1), E' \\t\\r'))
         from s cross join lateral pg_catalog.unnest(nyx.link_raws(s.body)) with ordinality as x(raw, n)
        where pg_catalog.length(s.body) >= 5000 and x.n <= ${LINK_CAP}),
     cx as (select distinct w.splace, w.steam, w.key from w),  -- each word is resolved once per place it is written in, not once per page
     cand as (
       select c.key, case c.kind when 'title' then 0 else 1 end as kind, q.id, q.place, q.team_id, q.updated_at
         from nyx.link_candidates((select coalesce(pg_catalog.array_agg(distinct cx2.key), '{}') from cx cx2)) c
         join nyx.pages q on q.id = c.page_id),
     best as (
       select distinct on (cx.splace, cx.steam, cx.key) cx.splace, cx.steam, cx.key, c.id as tid
         from cx join cand c on c.key = cx.key
        where case cx.splace
                when 'team' then c.place = 'company' or (c.place = 'team' and c.team_id = cx.steam)
                when 'company' then c.place = 'company'
                else true end
        order by cx.splace, cx.steam, cx.key, case c.place when 'mine' then 0 when 'team' then 1 else 2 end, c.kind, c.updated_at desc, c.id),
     e as (  -- a page linking to itself is an edge too, as resolve_links lists it; clients drawing the graph should expect { from: a, to: a }
       select distinct w.sid as f, b.tid as t from w join best b on b.splace = w.splace and b.steam is not distinct from w.steam and b.key = w.key
        where b.tid in (select id from s)),
     deg as (select z.id, count(*) as n from (select f as id from e where f <> t union all select t from e where f <> t) z group by z.id),
     sel as (
       select s.id, s.title, s.place, s.team_id, s.section, s.review_by, coalesce(deg.n, 0) as n,
              row_number() over (order by coalesce(deg.n, 0) desc, pg_catalog.lower(s.title), s.title, s.id) as rn
         from s left join deg on deg.id = s.id
        order by rn limit $3),
     ed as (
       select e.f, e.t from e join sel a on a.id = e.f join sel b on b.id = e.t order by a.rn, b.rn limit ${GRAPH_MAX_EDGES + 1})
     select (select count(*) from s)::int as total,
            (select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', sel.id, 'title', sel.title, 'place', sel.place, 'team_id', sel.team_id,
                     'team_name', t.name, 'section', sel.section, 'review_by', sel.review_by) order by sel.rn), '[]'::jsonb)
               from sel left join nyx.teams t on t.id = sel.team_id) as nodes,
            (select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('from', ed.f, 'to', ed.t)), '[]'::jsonb) from ed) as edges`,
    [place, teamId, limit]).catch((e) => { throw (e as { code?: string }).code === '57014' ? slow() : e; })).rows[0];

  const nodes = (r.nodes as any[]).map((n) => ({
    id: n.id as string, title: n.title as string, place: placeRef(ctx, n.place, n.team_id, n.team_name),
    section: (n.section ?? null) as string | null,
    review: n.review_by ? { status: review(ctx, n.review_by)!.status } : null,
  }));
  const allEdges = r.edges as { from: string; to: string }[];
  const edges_truncated = allEdges.length > GRAPH_MAX_EDGES;
  const edges = allEdges.slice(0, GRAPH_MAX_EDGES);
  const total = r.total as number;
  const truncated = total > nodes.length;
  // Counts only: no page ids, no titles, no place text beyond its kind.
  await c.query("insert into nyx.audit_log (user_id, action, place, detail) values ($1, 'graph', $2, $3)",
    [ctx.me, place, JSON.stringify({ nodes: nodes.length, edges: edges.length, total, truncated, edges_truncated })]);
  return { nodes, edges, total, truncated, edges_truncated };
}
