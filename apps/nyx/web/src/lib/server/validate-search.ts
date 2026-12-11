// GET /api/search (docs/API.md 9, and src/rest-search.ts, which wins where they differ), checked by hand like every answer of the core.
// Split from validate.ts to keep that file short; it uses the same checks. A wrong shape is a ShapeError, never a half-drawn screen.
import { bad, day, id, int, list, nullable, pagePerson, placeOf, readReview, rec, str } from './validate.ts';
import type { SearchHit, SearchResult } from './types.ts';

const MAX_HITS = 100;
const MAX_MARKS = 200;
const CURSOR_MAX = 2_000;
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 1e9;

/** The marks are ranges the core worked out: a list is needed, but an entry that is not a pair of whole numbers is dropped (lib/marks.ts clamps the rest). */
function marks(v: unknown, path: string): [number, number][] {
  if (!Array.isArray(v)) return bad(path);
  const out: [number, number][] = [];
  for (const m of v.slice(0, MAX_MARKS) as unknown[]) if (Array.isArray(m) && m.length === 2 && whole(m[0]) && whole(m[1])) out.push([m[0], m[1]]);
  return out;
}

function hit(v: unknown, path: string): SearchHit {
  const o = rec(v, path);
  const place = placeOf(o.place, `${path}.place`);
  const snippet = rec(o.snippet, `${path}.snippet`);
  return {
    id: id(o.id, `${path}.id`),
    title: str(o.title, `${path}.title`, 1_000),
    place: place.kind,
    placeName: place.name,
    owner: nullable(o.owner, (x) => pagePerson(x, `${path}.owner`)),
    checked: nullable(o.checked_date, (x) => day(x, `${path}.checked_date`)),
    review: nullable(o.review, (x) => readReview(x, `${path}.review`)),
    snippet: { text: str(snippet.text, `${path}.snippet.text`, 2_000), marks: marks(snippet.marks, `${path}.snippet.marks`) },
    disagrees: list(o.disagrees, `${path}.disagrees`, (x, p) => {
      const d = rec(x, p);
      const other = rec(d.page, `${p}.page`);
      const pl = placeOf(other.place, `${p}.page.place`);
      return { id: id(other.id, `${p}.page.id`), title: str(other.title, `${p}.page.title`, 1_000), place: pl.kind, placeName: pl.name };
    }, 50),
  };
}

export function parseSearch(v: unknown): SearchResult {
  const o = rec(v, 'search');
  const c = rec(o.counts, 'search.counts');
  const cursor = nullable(o.next_cursor, (x) => (typeof x === 'string' && x.length > 0 && x.length <= CURSOR_MAX ? x : bad('search.next_cursor')));
  return {
    q: str(o.q, 'search.q', 1_000),
    counts: { all: int(c.all, 'search.counts.all'), mine: int(c.mine, 'search.counts.mine'), team: int(c.team, 'search.counts.team'), company: int(c.company, 'search.counts.company') },
    items: list(o.items, 'search.items', hit, MAX_HITS),
    nextCursor: cursor,
  };
}

/** The core's 422 on a search is about `q`: too long, or something else (the core's own words are never shown). */
export function searchFieldError(body: unknown): 'too_long' | 'other' {
  try {
    const fields = rec(rec(body, 'invalid').error, 'invalid.error').fields;
    if (!Array.isArray(fields)) return 'other';
    for (const f of fields.slice(0, 50) as unknown[]) {
      const o = rec(f, 'invalid.field');
      if (o.field === 'q') return o.code === 'too_long' ? 'too_long' : 'other';
    }
  } catch {
    // not the contract's shape
  }
  return 'other';
}
