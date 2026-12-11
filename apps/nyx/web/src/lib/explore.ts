// What the Explore tree works out from its address and from the core's answers for the places. Pure: the same code runs on the server (the load) and in the page.
// The tree is the My team and Company lists' own building blocks (sections, rows, "See all") for three places at once: one column, no table.
import { readListQuery, rowView, SECTION_ROWS, type RowView, type SectionView } from './places.ts';
import type { PlacePages } from './server/types.ts';
import { W } from './words.ts';

export type PlaceKey = 'mine' | 'team' | 'company';
export interface ExploreQuery {
  /** The words in the filter box (trimmed; empty for none). */
  q: string;
  /** "See all" of one section reads one place only; null is every place. */
  place: PlaceKey | null;
  section: string | null;
  /** The next rows of that section (the core's own cursor, opaque). */
  cursor: string | null;
  /** "See all" of the pages that have no section. */
  other: boolean;
}

/** The tree's own address, with only the parameters in force, in one order. */
export function exploreHref(o: Partial<ExploreQuery> = {}): string {
  const sp = new URLSearchParams();
  if (o.q) sp.set('q', o.q);
  if (o.place) {
    sp.set('place', o.place);
    if (o.section) sp.set('section', o.section);
    else if (o.other) sp.set('other', '1');
    if (o.cursor) sp.set('cursor', o.cursor);
  }
  const s = sp.toString();
  return `/explore${s ? `?${s}` : ''}`;
}

export function readExploreQuery(sp: URLSearchParams): ExploreQuery {
  const place = sp.get('place');
  const key: PlaceKey | null = place === 'mine' || place === 'team' || place === 'company' ? place : null;
  const l = readListQuery(sp);
  // a section, "the others" or a cursor mean one place: with no place they say nothing
  return { q: l.q, place: key, section: key ? l.section : null, cursor: key ? l.cursor : null, other: key ? l.other : false };
}

/** A row of the tree: the lists' row, but the owner is named only when it is not the reader. */
export type ExploreRow = RowView;
export interface ExplorePlaceView {
  key: PlaceKey;
  heading: string;
  /** "[n] pages": all of the place, or the ones the filter found. */
  total: string;
  state: 'empty' | 'none' | 'list';
  sections: (Omit<SectionView, 'rows'> & { rows: ExploreRow[]; count: string })[];
  /** More pages exist than could be read: the screen says so. */
  capped: boolean;
  more: { href: string; label: string } | null;
}
export interface ExploreView {
  q: string;
  places: ExplorePlaceView[];
  /** "See all" of one section is on: the way back to every section. */
  back: string | null;
  /** A filter is on: the way out of it. */
  clear: string | null;
}

const heading = (key: PlaceKey, names: { team: string; company: string }): string => W.placeLine(key, names.team, names.company);

export function exploreView(places: { key: PlaceKey; pages: PlacePages }[], query: ExploreQuery, names: { team: string; company: string }): ExploreView {
  const sectionView = !!query.section;
  const otherView = query.other && !sectionView;
  const whole = sectionView || otherView;
  const out: ExplorePlaceView[] = [];
  for (const { key, pages } of places) {
    if (key === 'team' && !names.team) continue; // a person in no team has no team place
    const state = pages.counts.all === 0 && !query.q ? 'empty' : query.q && pages.total === 0 ? 'none' : 'list';
    const sections: ExplorePlaceView['sections'] = [];
    for (const [n, s] of pages.sections.entries()) {
      if (s.total === 0 || (otherView && s.name !== null)) continue;
      const mine = pages.items.filter((r) => r.section === s.name);
      if (mine.length === 0) continue; // never drawn with no rows
      const shown = whole ? mine : mine.slice(0, SECTION_ROWS);
      const more = !whole && s.total > shown.length;
      const seeAll = more ? { href: exploreHref({ q: query.q, place: key, ...(s.name === null ? { other: true } : { section: s.name }) }), label: W.team.seeAll(s.total) } : null;
      sections.push({
        key: `${s.name ?? '-'}-${n}`, name: s.name ?? W.team.otherPages, count: W.explore.pages(s.total), seeAll,
        rows: shown.map((r, i) => ({ ...rowView(r, i), owner: r.owner && !r.owner.me ? r.owner.name : '' })),
      });
    }
    out.push({
      key, heading: heading(key, names), total: W.explore.pages(pages.total), state, sections, capped: pages.capped,
      more: pages.nextCursor && sectionView ? { href: exploreHref({ q: query.q, place: key, section: query.section, cursor: pages.nextCursor }), label: W.team.morePages } : null,
    });
  }
  return { q: query.q, places: out, back: whole ? exploreHref({ q: query.q }) : null, clear: query.q ? exploreHref() : null };
}
