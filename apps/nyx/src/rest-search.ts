import { ApiError, Fields } from './http.ts';
import { CURSOR_TTL_MS, MAX_OFFSET, dec, enc, parseLimit } from './pages-api.ts';
import { person, placeRef, review, type Ctx } from './shape.ts';
import { countMatches, searchPages } from './search.ts';

const SNIPPET_MAX = 240;
/** Page text is untrusted and can be 200 KB: look at this much of it, and strip markdown from one short sentence only. Every pattern is linear or bounded. */
const SCAN_MAX = 40_000;
const SENTENCE_MAX = 2_000;

/** Plain words of a query: quoted phrases split into words, `or` and `-word` dropped. */
function queryTerms(q: string): string[] {
  const out: string[] = [];
  for (const m of q.slice(0, 1000).toLowerCase().replace(/"/g, ' ').matchAll(/(^|\s)(-?)([\p{L}\p{N}]+)/gu)) {
    if (m[2] === '-' || m[3] === 'or') continue;
    out.push(m[3]);
  }
  return out;
}
/** One sentence of markdown source to plain text. No pattern can backtrack: no `[` inside a group, and every run is bounded. */
const stripMarkdown = (s: string) => s
  .replace(/```[^`]{0,2000}```/g, ' ')
  .replace(/\[\[([^\]|[]{0,200})(?:\|([^\][]{0,200}))?\]\]/g, (_m, a: string, b?: string) => b || a)
  .replace(/!?\[([^\][]{0,200})\]\([^)(]{0,200}\)/g, '$1').replace(/^[#>\-*+\s]{1,20}/, '').replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();

/** Sentences by a plain scan (a . ! ? or a line break ends one): linear, and each is cut to SENTENCE_MAX. */
function sentencesOf(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : '\n';
    const stop = ch === '.' || ch === '!' || ch === '?';
    // A . ! ? ends a sentence only before a space or the end (so example.com stays whole); a line break always does.
    if ((stop && (i + 1 >= text.length || /\s/.test(text[i + 1]))) || ch === '\n' || i - start >= SENTENCE_MAX) {
      let end = i + 1;
      while (end < text.length && (text[end] === '.' || text[end] === '!' || text[end] === '?')) end++;
      const sent = text.slice(start, Math.min(end, start + SENTENCE_MAX)).trim();
      if (sent) out.push(sent);
      start = end; i = end - 1;
    }
  }
  return out;
}

/** The best-matching sentence (at most 240 chars) with [start, end) marks in UTF-16 units. Plain text. */
export function snippet(body: string, oneLine: string, q: string): { text: string; marks: [number, number][] } {
  const terms = queryTerms(q);
  const matches = (w: string) => terms.some((t) => w === t || (t.length >= 3 && (w.startsWith(t) || t.startsWith(w) && w.length >= 4)));
  const find = (text: string) => {
    const marks: [number, number][] = [];
    for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) if (matches(m[0].toLowerCase())) marks.push([m.index!, m.index! + m[0].length]);
    return marks;
  };
  let best = ''; let bestN = -1;
  for (const s of sentencesOf(body.slice(0, SCAN_MAX))) { const n = find(s).length; if (n > bestN) { best = s; bestN = n; } }
  let text = bestN > 0 ? stripMarkdown(best) : stripMarkdown(oneLine) || stripMarkdown(best);
  if (text.length > SNIPPET_MAX) {
    const first = find(text)[0]?.[0] ?? 0;
    const start = Math.max(0, Math.min(first - 40, text.length - SNIPPET_MAX));
    text = text.slice(start, start + SNIPPET_MAX);
  }
  return { text, marks: find(text) };
}

const DISAGREES_PER_HIT = 5;

export async function search(ctx: Ctx, qs: URLSearchParams) {
  const { c } = ctx;
  const f = new Fields();
  for (const k of qs.keys()) if (!['q', 'place', 'limit', 'cursor'].includes(k)) throw new ApiError(400, 'bad_request', `Unknown parameter ${k}.`);
  const q = qs.get('q');
  if (q === null || !q.trim()) f.add('q', 'required', 'q is required.');
  else if ([...q.trim()].length > 200) f.add('q', 'too_long', 'q is too long (at most 200).');
  const place = qs.get('place');
  if (place !== null && !['mine', 'team', 'company'].includes(place)) throw new ApiError(400, 'bad_request', 'place must be mine, team or company.');
  f.done();
  const query = q!.trim();
  const limit = parseLimit(qs.get('limit'), 25, 100);
  const qhash = enc([query, place, limit]);
  let offset = 0;
  const cur = qs.get('cursor');
  if (cur) {
    const d = dec(cur);
    if (!d || d.h !== qhash || !Number.isSafeInteger(d.o) || d.o < 0 || d.o > MAX_OFFSET || typeof d.t !== 'number' || Date.now() - d.t > CURSOR_TTL_MS || d.t > Date.now() + 60_000) throw new ApiError(400, 'bad_request', 'That cursor is not valid.');
    offset = d.o;
  }

  // RLS decides what can be read. Pages only, in SQL, so briefs never crowd out a page. The order is nyx_search's own: the place goes
  // to SQL and the same-title demotion runs over the page being returned (searchPages does both). Counts come from a count query.
  const per = await countMatches(c, query);
  const counts = { all: per.mine + per.team + per.company, mine: per.mine, team: per.team, company: per.company };
  const shownTotal = place ? per[place as 'mine' | 'team' | 'company'] : counts.all;
  const pageHits = await searchPages(c, query, place, limit, { offset, pagesOnly: true });

  const ids = pageHits.map((h) => h.id);
  const extra = new Map<string, any>();
  const disMap = new Map<string, any[]>();
  if (ids.length) {
    for (const r of (await c.query(
      `select p.id, left(p.body, ${SCAN_MAX}) as body, p.team_id, p.owner_user, p.review_by, t.name as team_name
         from nyx.pages p left join nyx.teams t on t.id = p.team_id where p.id = any ($1::uuid[])`, [ids])).rows) extra.set(r.id, r);
    // Disagreements are worked out against every page the caller can read, not only against the other hits.
    for (const r of (await c.query(
      `select * from (
         select p.id as page_id, q.id, q.title, q.place, q.team_id, q.source_date, q.checked_date, t.name as team_name,
                row_number() over (partition by p.id order by q.updated_at desc, q.id) as rn
           from nyx.pages p
           join nyx.pages q on q.id <> p.id and q.status = 'current' and q.page_type = 'page' and not (q.place = p.place and q.team_id is not distinct from p.team_id)
            and (lower(q.title) = lower(p.title) or lower(q.title) = any (select lower(a) from unnest(p.aliases) a)
                 or exists (select 1 from unnest(q.aliases) a where lower(a) = lower(p.title) or lower(a) = any (select lower(b) from unnest(p.aliases) b)))
           left join nyx.teams t on t.id = q.team_id
          where p.id = any ($1::uuid[])) d
        where d.rn <= $2 order by d.page_id, d.rn`, [ids, DISAGREES_PER_HIT])).rows) {
      (disMap.get(r.page_id) ?? disMap.set(r.page_id, []).get(r.page_id)!).push(r);
    }
  }
  const items = pageHits.flatMap((h) => {
    const x = extra.get(h.id);
    if (!x) return []; // gone between the two reads (purged, or the caller left the team)
    return [{
      id: h.id, title: h.title, one_line: h.one_line, place: placeRef(ctx, h.place, x.team_id, x.team_name),
      owner: person(ctx, x.owner_user, h.owner), checked_date: h.checked_date ?? null, review: review(ctx, x.review_by),
      snippet: snippet(x.body, h.one_line, query),
      disagrees: (disMap.get(h.id) ?? []).map((d) => ({
        page: { id: d.id, title: d.title, place: placeRef(ctx, d.place, d.team_id, d.team_name) },
        source_date: d.source_date ?? null, checked_date: d.checked_date ?? null,
      })),
    }];
  });
  // Counts only: no words searched for, no page ids, no titles.
  await c.query("insert into nyx.audit_log (user_id, action, place, detail) values ($1, 'search', $2, $3)",
    [ctx.me, place, JSON.stringify({ counts, returned: items.length })]);
  return {
    q: query, counts, items,
    next_cursor: offset + limit < shownTotal ? enc({ h: qhash, o: offset + limit, t: Date.now() }) : null,
  };
}
