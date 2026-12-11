// GET /api/places/:id (docs/API.md 10) and GET /api/places/:id/pages (8.3), and the answer of POST /api/proposals (11.9), checked by hand like every answer of the core.
// Split from validate.ts to keep that file short; it uses the same checks. A wrong shape is a ShapeError, never a half-drawn screen.
import { bad, day, id, int, list, nullable, oneOf, pagePerson, placeOf, readReview, rec, str } from './validate.ts';
import type { PagePerson, PlaceInfo, PlacePages, PlaceRow } from './types.ts';

const counts = (v: unknown, path: string): { all: number; due: number; yours: number } => {
  const c = rec(v, path);
  return { all: int(c.all, `${path}.all`), due: int(c.review_due, `${path}.review_due`), yours: int(c.yours, `${path}.yours`) };
};
const kindOf = (v: unknown, path: string): { kind: 'team' | 'company'; name: string } => {
  const p = placeOf(v, path);
  return { kind: oneOf(p.kind, ['team', 'company'] as const, `${path}.kind`), name: p.name };
};

export function parsePlace(v: unknown): PlaceInfo {
  const o = rec(v, 'place');
  const p = kindOf(o.place, 'place.place');
  const can = rec(o.can, 'place.can');
  const flag = (x: unknown, path: string): boolean => (typeof x === 'boolean' ? x : bad(path));
  return {
    kind: p.kind,
    name: p.name,
    pageTotal: int(o.page_total, 'place.page_total'),
    counts: counts(o.counts, 'place.counts'),
    sections: list(o.sections, 'place.sections', (x, q) => str(x, q, 200), 500),
    curators: list(o.curators, 'place.curators', (x, q): PagePerson => pagePerson(x, q), 200),
    can: { addPage: flag(can.add_page, 'place.can.add_page'), suggestPage: flag(can.suggest_page, 'place.can.suggest_page') },
  };
}

function row(v: unknown, path: string): PlaceRow {
  const o = rec(v, path);
  return {
    id: id(o.id, `${path}.id`),
    title: str(o.title, `${path}.title`, 1_000),
    oneLine: str(o.one_line, `${path}.one_line`, 2_000),
    section: nullable(o.section, (x) => str(x, `${path}.section`, 500)),
    owner: nullable(o.owner, (x): PagePerson => pagePerson(x, `${path}.owner`)),
    checked: day(o.checked_date, `${path}.checked_date`),
    review: nullable(o.review, (x) => readReview(x, `${path}.review`)),
  };
}

export function parsePlacePages(v: unknown): PlacePages {
  const o = rec(v, 'pages');
  const cursor = nullable(o.next_cursor, (x) => (typeof x === 'string' && x.length > 0 && x.length <= 2_000 ? x : bad('pages.next_cursor')));
  return {
    counts: counts(o.counts, 'pages.counts'),
    total: int(o.total, 'pages.total'),
    sections: list(o.sections, 'pages.sections', (x, q) => {
      const s = rec(x, q);
      return { name: nullable(s.name, (n) => str(n, `${q}.name`, 500)), total: int(s.total, `${q}.total`) };
    }, 500),
    items: list(o.items, 'pages.items', row, 100),
    nextCursor: cursor,
    capped: false,
  };
}

/** The answer of POST /api/proposals: who was asked, and the page when it was published at once. Anything that is not that is null (the write happened; it is not asked again). */
export function parseProposalMade(v: unknown): { reviewer: string | null; pageId: string | null } | null {
  try {
    const o = rec(v, 'made');
    const p = rec(o.proposal, 'made.proposal');
    const reviewer = nullable(p.reviewer, (x) => pagePerson(x, 'made.proposal.reviewer').name);
    const merged = nullable(o.merged, (x) => id(rec(x, 'made.merged').page_id, 'made.merged.page_id'));
    return { reviewer, pageId: merged };
  } catch {
    return null;
  }
}
