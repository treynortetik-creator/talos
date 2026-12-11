// What the Search screen works out from its address and from the core's answer. Pure: the same code runs on the server (the load) and in the page.
import { formatDay } from './dates.ts';
import { pageHref } from './links.ts';
import { markSegments, type Segment } from './marks.ts';
import type { FieldCode, FieldKey } from './server/validate.ts';
import type { Place, SearchResult } from './server/types.ts';
import { W } from './words.ts';

/** The longest search the core takes, in characters (the core counts whole characters, after trimming). */
export const QUERY_MAX = 200;

export type QueryState = 'none' | 'ok' | 'long';
/** The words from `q`: trimmed. Nothing is "none" (the field alone, no request); more than 200 characters is "long" (a field error, no request). */
export function readQuery(raw: string | null): { q: string; state: QueryState } {
  const q = (raw ?? '').trim();
  if (!q) return { q: '', state: 'none' };
  return { q, state: [...q].length > QUERY_MAX ? 'long' : 'ok' };
}

/** A place filter; anything that is not one of the three is ignored (all places). */
export const readPlace = (raw: string | null): Place | null => (raw === 'mine' || raw === 'team' || raw === 'company' ? raw : null);

/** A cursor as the core makes it (url-safe base64). Anything else is ignored: the first page. */
export const readCursor = (raw: string | null): string | null => (raw !== null && /^[A-Za-z0-9_-]{1,2000}$/.test(raw) ? raw : null);

/** Where a page of results starts, for the words "26\u201350 of 90" only (the core's cursor is opaque and is never read). A whole number up to a million, else 0. */
export const readFrom = (raw: string | null): number => (raw !== null && /^\d{1,7}$/.test(raw) && Number(raw) <= 1_000_000 ? Number(raw) : 0);

/** The core's page size when none is asked for. */
const PAGE = 25;

/** The core takes a title of at most 200 UTF-16 units, on one line: longer words, or words with a line break, can be searched for but not made into a page. */
export const canStart = (q: string): boolean => q.length <= 200 && !/[\n\r\u2028\u2029]/.test(q);

/** An address on the Search screen: the words, and the place, the cursor and where that page starts when there are some. */
export function searchHref(q: string, place: Place | null, cursor: string | null = null, from = 0): string {
  if (!q) return '/search';
  const sp = new URLSearchParams({ q });
  if (place) sp.set('place', place);
  if (cursor) {
    sp.set('cursor', cursor);
    if (from > 0) sp.set('from', String(from));
  }
  return `/search?${sp}`;
}

export interface HitView {
  key: string;
  placeKind: Place;
  placeLabel: string;
  title: string;
  /** Null for an id that is not a page's: the title is then plain text. */
  href: string | null;
  parts: Segment[];
  /** "Checked [date], owner [person]", or nothing when neither is known. */
  checked: string;
  chips: { text: string; tone: 'amber' }[];
}
export interface SearchView {
  counts: SearchResult['counts'];
  /** How many pages there are in the place being looked at. */
  total: number;
  hits: HitView[];
  /** The next page of results: its address and "Next [n] pages", or null. */
  more: { href: string; label: string } | null;
  /** "26\u201350 of 90" on a page after the first, else null. */
  range: string | null;
}

const pick = (c: SearchResult['counts'], place: Place | null): number => (place ? c[place] : c.all);

export function searchView(r: SearchResult, q: string, place: Place | null, from = 0): SearchView {
  const total = pick(r.counts, place);
  const end = from + r.items.length;
  return {
    counts: r.counts,
    total,
    more: r.nextCursor ? { href: searchHref(q, place, r.nextCursor, end), label: W.search.next(Math.max(1, Math.min(PAGE, total - end))) } : null,
    range: from > 0 && r.items.length ? W.search.range(from + 1, Math.min(end, Math.max(total, from + 1)), total) : null,
    hits: r.items.map((h, i) => {
      const where = [...new Set(h.disagrees.map((d) => d.place))].map((p) => ({ text: W.search.disagrees(W.placeName(p)), tone: 'amber' as const }));
      const late = h.review?.status === 'late' ? [{ text: W.search.late(Math.max(1, -h.review.daysLeft)), tone: 'amber' as const }] : [];
      return {
        key: `${h.id}-${i}`,
        placeKind: h.place,
        placeLabel: W.placeName(h.place),
        title: W.titleOf(h.title),
        href: pageHref(h.id),
        parts: markSegments(h.snippet.text, h.snippet.marks),
        checked: W.search.checked(h.checked ? formatDay(h.checked) : null, h.owner ? (h.owner.me ? W.search.you : h.owner.name) : null),
        chips: [...where, ...late],
      };
    }),
  };
}

const MAX_OF: Record<'title' | 'oneLine' | 'body', number> = { title: W.edit.maxChars.title, oneLine: W.edit.maxChars.oneLine, body: W.edit.maxChars.body };
/** What a refused "Start a page in Mine" says: the first field the core named, in the editor's words. The core's own words are never shown. */
export function startErrorWords(errors: Partial<Record<FieldKey, FieldCode>>): string {
  for (const k of ['title', 'oneLine', 'body'] as const) {
    const code = errors[k];
    if (!code) continue;
    return code === 'required' ? W.edit.errors.required(W.edit.errorNames[k]) : code === 'too_long' ? W.edit.errors.too_long(MAX_OF[k]) : W.edit.errors.bad_format(W.edit.errorChecks[k]);
  }
  return W.edit.errors.other;
}
