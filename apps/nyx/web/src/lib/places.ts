// What the My team and Company lists work out from their address and from the core's answer. Pure: the same code runs on the server (the load) and in the page.
import { addDays, formatDay, formatDayShort } from './dates.ts';
import { pageHref } from './links.ts';
import { reviewLabelFromLeft } from './review.ts';
import { readCursor, searchHref } from './search.ts';
import type { PlaceInfo, PlacePages, PlaceRow } from './server/types.ts';
import { W } from './words.ts';

export type ListKind = 'team' | 'company';
export type Filter = 'all' | 'due' | 'yours';
export interface ListQuery {
  /** The words in the list's own search field (trimmed; empty for none). */
  q: string;
  filter: Filter;
  /** "See all" of one section: its name, or null. */
  section: string | null;
  /** The next page of that section's rows (the core's own, opaque). */
  cursor: string | null;
  /** "See all" of the pages that have no section (the core cannot ask for them by name: they are found by reading the list). */
  other: boolean;
}

/** Sections are shown short on the list itself: this many rows, then [See all [n]]. */
export const SECTION_ROWS = 5;
/** The longest list search the app sends (as the Search screen's). */
export const WORDS_MAX = 200;
const SECTION_MAX = 500;

/** The list's own address (`/team`, `/company`), with the words, the filter and the section when there are some. */
export function listHref(kind: ListKind, o: Partial<Pick<ListQuery, 'q' | 'filter' | 'section' | 'cursor' | 'other'>> = {}): string {
  const sp = new URLSearchParams();
  if (o.q) sp.set('q', o.q);
  if (o.filter && o.filter !== 'all') sp.set('show', o.filter);
  if (o.section) sp.set('section', o.section);
  else if (o.other) sp.set('other', '1');
  if (o.cursor) sp.set('cursor', o.cursor);
  const s = sp.toString();
  return `/${kind}${s ? `?${s}` : ''}`;
}

export function readListQuery(sp: URLSearchParams): ListQuery {
  const q = [...(sp.get('q') ?? '').trim()].slice(0, WORDS_MAX).join('').trim();
  const show = sp.get('show');
  const section = sp.get('section');
  return {
    q,
    filter: show === 'due' || show === 'yours' ? show : 'all',
    section: section !== null && section.trim() !== '' && section.length <= SECTION_MAX ? section : null,
    cursor: readCursor(sp.get('cursor')),
    other: sp.get('other') === '1' && !(section !== null && section.trim() !== ''),
  };
}

export interface RowView {
  key: string;
  title: string;
  /** Null for an id that is not a page's: the title is then plain text. */
  href: string | null;
  oneLine: string;
  owner: string;
  checked: string;
  review: { text: string; tone: 'plain' | 'amber' } | null;
}
export interface SectionView {
  key: string;
  name: string;
  rows: RowView[];
  seeAll: { href: string; label: string } | null;
}
export interface ListView {
  kind: ListKind;
  name: string;
  header: string;
  state: 'empty' | 'none' | 'list';
  /** The button beside the title: [Add a page] or [Suggest a new page]; null when the person may do neither. */
  button: { label: string; href: string } | null;
  /** The two buttons of the Empty screen. */
  emptyButton: { label: string; href: string } | null;
  searchLabel: string;
  filters: { key: Filter; label: string; href: string; on: boolean }[];
  /** "[n] pages with "[words]" in My team" while searching and something is found. */
  found: string | null;
  sections: SectionView[];
  /** "See all" of one section is on: the way back to every section. */
  allSections: string | null;
  more: { href: string; label: string } | null;
  /** More pages exist than the list could read: the screen says so. */
  capped: boolean;
  filterNone: boolean;
  noneLook: string;
  noneClear: string;
}

export function rowView(r: PlaceRow, i: number): RowView {
  let review: RowView['review'] = null;
  if (r.review) {
    const label = reviewLabelFromLeft(r.review.daysLeft);
    // the core says days left, not today: today is the review date less those days (so the year of "By Jan 12" needs no clock of ours)
    const today = addDays(r.review.by, -r.review.daysLeft);
    review = W.listReview(label) ?? { text: W.team.reviewBy(formatDayShort(r.review.by, today)), tone: 'plain' };
  }
  return { key: `${r.id}-${i}`, title: W.titleOf(r.title), href: pageHref(r.id), oneLine: r.oneLine, owner: r.owner ? (r.owner.me ? W.you : r.owner.name) : '', checked: formatDay(r.checked), review };
}

export function listView(kind: ListKind, info: PlaceInfo, pages: PlacePages, query: ListQuery): ListView {
  const sectionView = !!query.section;
  const otherView = query.other && !sectionView;
  const state = pages.counts.all === 0 && !query.q ? 'empty' : query.q && pages.total === 0 ? 'none' : 'list';
  const sections: SectionView[] = [];
  for (const [n, s] of pages.sections.entries()) {
    if (s.total === 0 || (otherView && s.name !== null)) continue;
    const mine = pages.items.filter((r) => r.section === s.name);
    // a section is never drawn with no rows (the load finds the rows of every section; one it could not find is left out, not drawn empty)
    if (mine.length === 0) continue;
    const whole = sectionView || otherView;
    const shown = whole ? mine : mine.slice(0, SECTION_ROWS);
    // the pages with no section have no name to ask for: their [See all] asks for "the pages that have none"
    const seeAll = !whole && s.total > shown.length ? { href: listHref(kind, { q: query.q, filter: query.filter, ...(s.name === null ? { other: true } : { section: s.name }) }), label: W.team.seeAll(s.total) } : null;
    sections.push({ key: `${s.name ?? '-'}-${n}`, name: s.name ?? W.team.otherPages, rows: shown.map(rowView), seeAll });
  }
  const filter = (key: Filter, label: string): ListView['filters'][number] => ({ key, label, href: listHref(kind, { q: query.q, filter: key }), on: query.filter === key && !sectionView && !otherView });
  const add = info.can.addPage;
  const label = add ? W.team.add : W.team.suggest;
  const href = `/${kind}/new`;
  return {
    kind,
    name: info.name,
    header: state === 'empty' ? W.team.headerEmpty(kind, info.name) : W.team.header(kind, info.name, info.pageTotal),
    state,
    button: add || info.can.suggestPage ? { label, href } : null,
    emptyButton: add ? { label: W.team.empty.addFirst, href } : info.can.suggestPage ? { label: W.team.empty.suggestFirst, href } : null,
    searchLabel: W.team.searchLabel(kind),
    filters: [filter('all', W.team.filters.all(pages.counts.all)), filter('due', W.team.filters.due(pages.counts.due)), filter('yours', W.team.filters.yours(pages.counts.yours))],
    found: query.q && pages.total > 0 ? W.team.found(kind, pages.total, query.q) : null,
    sections,
    allSections: sectionView || otherView ? listHref(kind, { q: query.q, filter: query.filter }) : null,
    more: pages.nextCursor && sectionView ? { href: listHref(kind, { q: query.q, filter: query.filter, section: query.section, cursor: pages.nextCursor }), label: W.team.morePages } : null,
    capped: pages.capped,
    filterNone: state === 'list' && pages.total === 0 && !query.q,
    noneLook: searchHref(query.q, null),
    noneClear: listHref(kind, { filter: query.filter }),
  };
}
