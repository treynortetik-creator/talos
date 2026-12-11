// What the History screen draws, worked out from what the core sent (no server code: the browser draws the same rows). The row words and the addresses.
import { dayOf, formatDayShort, formatTime } from './dates.ts';
import { readCursor, readFrom } from './search.ts';
import type { ListRow, VersionRow } from './server/types-history.ts';
import { W } from './words.ts';

const w = W.history;
/** How many versions one part of the list holds (the `limit` asked of the core). */
export const PAGE = 25;

/** A version number from the address: a whole number from 1 of up to 9 digits, else null. */
export const readN = (raw: string | null): number | null => (raw !== null && /^\d{1,9}$/.test(raw) && Number(raw) >= 1 ? Number(raw) : null);
export { readCursor, readFrom };

/** An address on the History screen: the part of the list, the version being looked at, and whether the person is being asked. Nothing is in an address that a person could not have followed. */
export function historyHref(pageId: string, o: { cursor?: string | null; from?: number; v?: number | null; confirm?: boolean } = {}): string {
  const sp = new URLSearchParams();
  if (o.cursor) {
    sp.set('cursor', o.cursor);
    if (o.from) sp.set('from', String(o.from));
  }
  if (o.v) sp.set('v', String(o.v));
  if (o.v && o.confirm) sp.set('confirm', '1');
  const q = sp.toString();
  return `/page/${pageId}/history${q ? `?${q}` : ''}`;
}

/** "Today, 9:20 AM", else "Dec 8, 6:41 AM" (the year too when it is not this year's). */
export function when(at: string, zone: string, today: string): string {
  const d = dayOf(at, zone);
  return `${d === today ? 'Today' : formatDayShort(d, today)}, ${formatTime(at, zone)}`;
}
/** "Dec 2": the day of a version, for the sentences that name one. */
export const dayWords = (at: string, zone: string, today: string): string => formatDayShort(dayOf(at, zone), today);

export interface RowView {
  /** Unique in the list (a check has no version). */
  key: string;
  /** Null for a check. */
  version: number | null;
  /** What happened: the core's own words (its summary), "Your Claude ..." for what the person's Claude did on a page of theirs, or "You brought back the [date] version". */
  title: string;
  when: string;
  /** Who, when the headline does not say: "Suggested and approved by you", or the person's name. */
  who: string | null;
  /** "2 lines added, 1 line removed"; null when no lines changed (and for a check). */
  lines: string | null;
  current: boolean;
  selected: boolean;
  /** Null for the page now and for a check: neither can be chosen. */
  href: string | null;
}

const name = (p: { name: string; me: boolean }): string => (p.me ? 'you' : p.name);
/** The person of a row, for a line that starts with them or is them: "You", the name, or "Someone" when the core has no person (an old row). */
const person = (p: { name: string; me: boolean } | null): string => (p === null ? W.edit.someone : p.me ? w.you : p.name);
/** The line about who suggested and who approved: null when it was nobody's suggestion. A person who suggested and approved their own is one person, however the names are spelt. */
export function whoLine(r: VersionRow): string | null {
  const s = r.suggestedBy;
  const a = r.approvedBy;
  if (!s || !a) return null;
  if (r.selfApproved || (s.me && a.me)) return s.me ? w.suggestedAndApprovedByYou : w.suggestedAndApproved(s.name);
  return w.suggestedApproved(name(s), name(a));
}

export interface RowOpts {
  zone: string;
  today: string;
  /** A page of mine: what the person's Claude did reads "Your Claude ...". */
  mine: boolean;
}
/** What a row says it is (the headline). */
export function rowTitle(r: ListRow, o: RowOpts): string {
  if (r.version === null) return r.summary;
  if (r.broughtBackFrom !== null) return w.broughtBack(person(r.by), dayWords(r.broughtBackFrom.at, o.zone, o.today));
  if (o.mine && r.via === 'claude') return `${w.claude}: ${r.summary}`;
  return r.summary;
}

export function rows(items: ListRow[], current: number, selected: number | null, o: RowOpts & { pageId: string; cursor: string | null; from: number }): RowView[] {
  return items.map((r, i) => {
    const key = r.version === null ? `check-${i}` : `v-${r.version}`;
    const base = { key, title: rowTitle(r, o), when: when(r.at, o.zone, o.today), selected: r.version !== null && r.version === selected };
    if (r.version === null) return { ...base, version: null, who: person(r.by), lines: null, current: false, href: null };
    const isCurrent = r.version === current;
    const says = r.broughtBackFrom !== null || (o.mine && r.via === 'claude');
    const line = whoLine(r);
    const who = line ?? (says || r.suggestedBy || r.approvedBy ? null : person(r.by));
    const lines = w.lines(r.whatChanged.addedLines, r.whatChanged.removedLines);
    return { ...base, version: r.version, who, lines: lines || null, current: isCurrent, href: isCurrent ? null : historyHref(o.pageId, { cursor: o.cursor, from: o.from, v: r.version }) };
  });
}

/** The link to the next part of a long list: how many it holds (what the core says is left, from its total and where this part began), never more than a part, never 0. */
export function nextLink(items: ListRow[], nextCursor: string | null, o: { total: number; from: number; pageId: string; v: number | null }): { href: string; label: string } | null {
  if (!nextCursor || items.length === 0) return null;
  const end = o.from + items.length;
  return { href: historyHref(o.pageId, { cursor: nextCursor, from: end, v: o.v }), label: w.next(Math.max(1, Math.min(PAGE, o.total - end))) };
}
