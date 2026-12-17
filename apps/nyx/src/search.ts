import type pg from 'pg';

export interface Hit {
  id: string; title: string; one_line: string; place: 'mine' | 'team' | 'company';
  owner: string | null; checked_date: string | null; source_date: string | null;
  expired: boolean; disagree: boolean; aliases: string[]; page_type: string;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

const HIT_COLS = `p.id, p.title, p.one_line, p.place, u.display_name as owner, p.checked_date, p.source_date,
            coalesce(p.review_by < current_date, false) as expired, p.aliases, p.page_type`;

/**
 * Nearest pages by meaning, among the pages this reader can already see (RLS on both tables), made by the same model and of the same length
 * as the query vector. `maxDistance` is a cosine distance: nothing further than that is a match, so an unrelated question finds nothing.
 */
export async function searchByMeaning(c: pg.PoolClient, vec: number[], model: string, place: string | null | undefined, maxDistance: number, limit = 25): Promise<Hit[]> {
  const r = await c.query(
    `select ${HIT_COLS}
       from nyx.page_embeddings e
       join nyx.pages p on p.id = e.page_id
       left join nyx.users u on u.id = p.owner_user
      where p.status = 'current' and e.model = $2 and e.dim = $3 and ($4::text is null or p.place = $4)
        and (e.embedding operator(public.<=>) $1::public.vector) <= $5
      order by e.embedding operator(public.<=>) $1::public.vector, p.updated_at desc
      limit $6`, [`[${vec.join(',')}]`, model, vec.length, place ?? null, maxDistance, limit]);
  return r.rows.map((x) => ({ ...x, disagree: false }));
}

export async function searchPages(c: pg.PoolClient, q: string, place?: string | null, limit = 25, opts: { offset?: number; pagesOnly?: boolean } = {}): Promise<Hit[]> {
  const r = await c.query(
    `select ${HIT_COLS}
       from nyx.pages p
       left join nyx.users u on u.id = p.owner_user,
            websearch_to_tsquery('english', $1) tq
      where p.status = 'current' and p.tsv @@ tq and ($2::text is null or p.place = $2) and (not $4::boolean or p.page_type = 'page')
      order by round((ts_rank_cd(p.tsv, tq)
                + case when lower(p.title) = lower($1) then 2 else 0 end
                + case when exists (select 1 from unnest(p.aliases) a where lower(a) = lower($1)) then 2 else 0 end)::numeric, 3) desc,
               case p.place when 'company' then 0 when 'team' then 1 else 2 end,
               coalesce(p.checked_date, p.source_date) desc nulls last,
               p.updated_at desc, p.id
      limit $3 offset $5`, [q, place ?? null, limit, opts.pagesOnly ?? false, opts.offset ?? 0]);
  const hits: Hit[] = r.rows.map((x) => ({ ...x, disagree: false }));
  markConflicts(hits);
  return hits;
}

/** How many pages match q, per place (pages only), under the caller's RLS. The match rule is the one searchPages uses. */
export async function countMatches(c: pg.PoolClient, q: string): Promise<Record<'mine' | 'team' | 'company', number>> {
  const r = await c.query(
    `select p.place, count(*)::int as n from nyx.pages p, websearch_to_tsquery('english', $1) tq
      where p.status = 'current' and p.page_type = 'page' and p.tsv @@ tq group by p.place`, [q]);
  const out = { mine: 0, team: 0, company: 0 };
  for (const x of r.rows) out[x.place as 'mine' | 'team' | 'company'] = x.n;
  return out;
}

/**
 * Same title or alias in more than one place: flag every page that clashes with a page from another place, and make sure a
 * mine page never sits above a company or team page it clashes with.
 */
export function markConflicts(hits: Hit[]): void {
  const keys = (h: Hit) => new Set([norm(h.title), ...h.aliases.map(norm)]);
  const ks = new Map<Hit, Set<string>>(hits.map((h) => [h, keys(h)]));
  const clash = (a: Hit, b: Hit) => a.place !== b.place && [...ks.get(a)!].some((k) => ks.get(b)!.has(k));
  for (const a of hits) for (const b of hits) if (a !== b && clash(a, b)) a.disagree = true;
  // Only mine pages move, and only later, so this settles.
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < hits.length; i++) {
      if (hits[i].place !== 'mine') continue;
      let last = -1;
      for (let j = i + 1; j < hits.length; j++) if (hits[j].place !== 'mine' && clash(hits[i], hits[j])) last = j;
      if (last > i) {
        const [m] = hits.splice(i, 1);
        hits.splice(last, 0, m);
        changed = true;
        break;
      }
    }
  }
}
