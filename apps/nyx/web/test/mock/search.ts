// The mock core's search and page creation, in the REAL core's shape (src/rest-search.ts and API.md 8.2.1), as far as the web app can get them wrong:
// the same parameters and refusals, counts for every place whatever the filter says, a cursor, snippets with [start, end) marks in UTF-16 units.
// Which pages match is simple (a word of the query is a word, or the start of a word, in the title or the sentence); the ranking is the order below.
import { ME, P, minePage, place, reviewOf, who2, type MockJson } from './fixtures.ts';

type J = MockJson;
type Place = 'mine' | 'team' | 'company';
interface Item { id: string; title: string; one: string; place: Place; owner: J | null; checked: string | null; review: string | null; text: string; disagrees: J[] }

const ref = (n: number, title: string, kind: Place): J => ({ id: P(n), title, place: place(kind) });
const odette = who2({ name: 'Odette Marsh' }, 6);
const dov = who2({ name: 'Dov Pellegrin' }, 4);
const me = who2(ME, 1, true);

const FOUND: Item[] = [
  {
    id: P(3), title: 'Returns policy', one: 'The company rule for sending things back.', place: 'company', owner: odette, checked: '2026-11-17', review: null,
    text: 'From November 16, 2026, customers can send back unopened shelving within 45 days of delivery.',
    disagrees: [{ page: ref(2, 'Returns: the window for sending back', 'team'), source_date: '2026-09-02', checked_date: '2026-09-03' }],
  },
  {
    id: P(2), title: 'Returns: the window for sending back', one: 'Unopened shelving: 30 days to send back, desks 14.', place: 'team', owner: dov, checked: '2026-09-03', review: '2026-12-01',
    text: 'Customers can send back unopened shelving within 30 days of delivery and desks within 14 days.',
    disagrees: [{ page: ref(3, 'Returns policy', 'company'), source_date: '2026-11-16', checked_date: '2026-11-17' }],
  },
  {
    id: P(19), title: 'Order for the school hall', one: 'Four shelving units, ordered in October.', place: 'mine', owner: me, checked: '2026-12-01', review: null,
    text: 'Asked about sending back four shelving units. Ordered in October, delivered November 12.', disagrees: [],
  },
];
/** 90 pages for "rota": thirty in each place, so a cursor is told for all places and for each one. */
const ROTA: Item[] = Array.from({ length: 90 }, (_, i) => {
  const kind = (['company', 'team', 'mine'] as const)[i % 3]!;
  return { id: P(1), title: `Rota page ${i + 1}`, one: 'A rota.', place: kind, owner: me, checked: '2026-12-01', review: null, text: `Who is on the rota in week ${i + 1}.`, disagrees: [] };
});
/** One page whose marks are hostile: out of order, overlapping, out of range, inside an emoji. And a sentence that is full of markup. */
const ODD_TEXT = '<b>x</b> & "q" \u{1F600} end';
const ODD: Item = { id: P(1), title: 'A page with odd marks', one: 'Odd.', place: 'mine', owner: me, checked: '2026-12-01', review: null, text: ODD_TEXT, disagrees: [] };
const ODD_MARKS: [number, number][] = [[15, 16], [0, 3], [2, 6], [90, 99], [-4, 2]];

const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** The words of a query: `or` and -word dropped, quotes ignored (as the real route reads them). */
const terms = (q: string): string[] => [...q.toLowerCase().replace(/"/g, ' ').matchAll(/(^|\s)(-?)([\p{L}\p{N}]+)/gu)].filter((m) => m[2] !== '-' && m[3] !== 'or').map((m) => m[3]!);
const hits = (w: string, ts: string[]): boolean => ts.some((t) => w === t || (t.length >= 3 && (w.startsWith(t) || (t.startsWith(w) && w.length >= 4))));
const marksOf = (text: string, ts: string[]): [number, number][] => [...text.matchAll(/[\p{L}\p{N}]+/gu)].filter((m) => hits(m[0].toLowerCase(), ts)).map((m) => [m.index!, m.index! + m[0].length]);

function candidates(q: string): Item[] {
  if (q === 'rota') return ROTA;
  if (q === 'badmarks') return [ODD];
  const ts = terms(q);
  return FOUND.filter((it) => wordsOf(`${it.title} ${it.text}`).some((w) => hits(w, ts)));
}

const e422 = (fields: { field: string; code: string }[]) => ({ status: 422, body: { error: { code: 'validation_failed', message: 'x', fields: fields.map((f) => ({ ...f, message: 'secret detail' })) } } });
const e400 = { status: 400, body: { error: { code: 'bad_request', message: 'x' } } };
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');

/** GET /api/search, as src/rest-search.ts answers it. */
export function searchAnswer(qs: URLSearchParams, mode = 'ok'): { status: number; body: unknown } {
  // a core that is down, that fails, or that sends what is not the contract's shape (the web app must end in its own words, not crash)
  if (mode === 'down') return { status: 503, body: { error: { code: 'unavailable', message: 'down' } } };
  if (mode === 'failed') return { status: 500, body: { error: { code: 'server_error', message: 'secret detail' } } };
  if (mode === 'bad') return { status: 200, body: { q: 'x', counts: 'many', items: [] } };
  for (const k of qs.keys()) if (!['q', 'place', 'limit', 'cursor'].includes(k)) return e400;
  const raw = qs.get('q');
  if (raw === null || !raw.trim()) return e422([{ field: 'q', code: 'required' }]);
  if ([...raw.trim()].length > 200) return e422([{ field: 'q', code: 'too_long' }]);
  const kind = qs.get('place');
  if (kind !== null && !['mine', 'team', 'company'].includes(kind)) return e400;
  const q = raw.trim();
  const limit = Number(qs.get('limit') ?? 25);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return e400;
  let offset = 0;
  const cur = qs.get('cursor');
  if (cur) {
    try {
      const d = JSON.parse(Buffer.from(cur, 'base64url').toString('utf8')) as { q?: string; p?: string | null; o?: number; l?: number; t?: number };
      // as the real core: a cursor is for these words, this place and this limit, and runs out (CURSOR_TTL_MS); 'expired' makes every one run out
      const ttl = mode === 'expired' ? -1 : 600_000;
      if (d.q !== q || (d.p ?? null) !== kind || d.l !== limit || !Number.isSafeInteger(d.o) || (d.o as number) < 0 || typeof d.t !== 'number' || Date.now() - d.t > ttl) return e400;
      offset = d.o as number;
    } catch {
      return e400;
    }
  }
  const all = candidates(q);
  const per = { mine: all.filter((i) => i.place === 'mine').length, team: all.filter((i) => i.place === 'team').length, company: all.filter((i) => i.place === 'company').length };
  const shown = kind ? all.filter((i) => i.place === kind) : all;
  const ts = terms(q);
  const items = shown.slice(offset, offset + limit).map((it) => ({
    id: it.id, title: it.title, one_line: it.one, place: place(it.place), owner: it.owner, checked_date: it.checked, review: it.review ? reviewOf(it.review) : null,
    snippet: { text: it.text, marks: it === ODD ? ODD_MARKS : marksOf(it.text, ts) }, disagrees: it.disagrees,
  }));
  return { status: 200, body: { q, counts: { all: all.length, ...per }, items, next_cursor: offset + limit < shown.length ? enc({ q, p: kind, o: offset + limit, l: limit, t: Date.now() }) : null } };
}

/** The raw answer for one query, for the unit tests (the same code that answers the mock core's address). */
export function RAW_SEARCH(q: string, kind: Place | null, cursor: string | null = null): unknown {
  const sp = new URLSearchParams({ q });
  if (kind) sp.set('place', kind);
  if (cursor) sp.set('cursor', cursor);
  return searchAnswer(sp).body;
}

let made = 0;
/** What POST /api/pages needs from the mock core: its public origin, its write state, the pages it holds and its record of writes. */
export interface CreateCtx { PUBLIC: string; write: string; pages: Record<string, J>; writes: { origin: string | null; body: unknown }[] }
/** Back to nothing made (the mock core's /__state does this). */
export const resetSearch = (): void => { made = 0; };

/** POST /api/pages (API.md 8.2.1): a page of mine, version 1. Origin is checked first, like every cookie write; then the fields, as the editor's save does. */
export function createAnswer(raw: string, origin: string | null, ctx: CreateCtx): { status: number; body: unknown } {
  let b: J;
  try {
    b = JSON.parse(raw) as J;
  } catch {
    return { status: 400, body: { error: { code: 'bad_request', message: 'bad json' } } };
  }
  ctx.writes.push({ origin, body: b });
  if (origin !== ctx.PUBLIC) return { status: 403, body: { error: { code: 'bad_origin', message: 'Cross-site request refused.' } } };
  if (ctx.write === 'down') return { status: 503, body: { error: { code: 'unavailable', message: 'down' } } };
  if (ctx.write === 'error') return { status: 500, body: { error: { code: 'server_error', message: 'secret detail' } } };
  const bad: { field: string; code: string }[] = [];
  const line = (field: string, max: number, need: boolean) => {
    if (typeof b[field] !== 'string' || (need && !b[field].trim())) bad.push({ field, code: 'required' });
    else if (b[field].length > max) bad.push({ field, code: 'too_long' });
  };
  line('title', 200, true);
  line('one_line', 500, true);
  line('body', 200_000, false);
  if (bad.length) return e422(bad);
  if (ctx.write === 'invalid') return e422([{ field: 'title', code: 'too_long' }]);
  made += 1;
  const n = 100 + made;
  const page = minePage(n, (b.title as string).trim(), (b.one_line as string).trim(), b.body as string);
  ctx.pages[page.id as string] = page;
  return { status: 201, body: { page, saved_at: page.updated_at } };
}
