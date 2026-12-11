// What the web app asks the core for: every path is the contract (docs/API.md). test/mock/core.ts imports this file.
export const PATHS = {
  me: '/api/me',
  start: '/api/start',
  settings: '/api/settings',
  /** API.md 9. `place` and `cursor` only when there are some. Never more than q, place and cursor: the core refuses any other parameter. */
  search: (q: string, place: string | null, cursor: string | null): string => {
    const sp = new URLSearchParams({ q });
    if (place) sp.set('place', place);
    if (cursor) sp.set('cursor', cursor);
    return `/api/search?${sp}`;
  },
  /** API.md 8.2.1: make a page of mine. */
  pages: '/api/pages',
  page: (id: string) => `/api/pages/${encodeURIComponent(id)}`,
  /** A deleted page of mine comes back (no body, no version). */
  pageRestore: (id: string): string => `/api/pages/${encodeURIComponent(id)}/restore`,
  /** API.md 10: a team's or the company's header, counts, sections, curators and what the person may do. */
  place: (id: string): string => `/api/places/${encodeURIComponent(id)}`,
  /** API.md 8.3: the list. Only the parameters the core knows, and only the ones in force. */
  placePages: (id: string, o: { q: string; owner: boolean; due: boolean; section: string | null; cursor: string | null; limit: number }): string => {
    const sp = new URLSearchParams();
    if (o.q) sp.set('q', o.q);
    if (o.owner) sp.set('owner', 'me');
    if (o.due) sp.set('review', 'due');
    if (o.section !== null) sp.set('section', o.section);
    if (o.cursor) sp.set('cursor', o.cursor);
    sp.set('limit', String(o.limit));
    return `/api/places/${encodeURIComponent(id)}/pages?${sp}`;
  },
  /** API.md 11.9: a new shared page is a proposal (a curator may publish it at once). */
  proposals: '/api/proposals',
  /** API.md 11.3: the Reviews board's lists. `view` is waiting, mine or decided; only the parameters the core knows. */
  proposalList: (view: 'waiting' | 'mine' | 'decided', limit: number): string => `/api/proposals?view=${view}&limit=${limit}`,
  /** API.md 11.4 and the writes of 11.5 to 11.10. */
  proposal: (id: string): string => `/api/proposals/${encodeURIComponent(id)}`,
  proposalDecide: (id: string): string => `/api/proposals/${encodeURIComponent(id)}/decide`,
  proposalAnswer: (id: string): string => `/api/proposals/${encodeURIComponent(id)}/answer`,
  proposalResubmit: (id: string): string => `/api/proposals/${encodeURIComponent(id)}/resubmit`,
  proposalWithdraw: (id: string): string => `/api/proposals/${encodeURIComponent(id)}/withdraw`,
  /** API.md 8.2.2: "Still right". */
  pageChecked: (id: string): string => `/api/pages/${encodeURIComponent(id)}/checked`,
  /** History (docs/UI-SPEC.md, routes proposed, NYX_HISTORY): every version of a page, newest first. `limit` and `cursor` only when there are some. */
  versions: (id: string, limit: number, cursor: string | null): string => {
    const sp = new URLSearchParams({ limit: String(limit) });
    if (cursor) sp.set('cursor', cursor);
    return `/api/pages/${encodeURIComponent(id)}/versions?${sp}`;
  },
  /** One version, with its change against `compare` (a version number; the page now when none is given). */
  version: (id: string, n: number, compare: number | null = null): string => `/api/pages/${encodeURIComponent(id)}/versions/${n}${compare === null ? '' : `?compare=${compare}`}`,
  /** A version becomes the page again (Mine): the version the person saw goes in the body. */
  bringBack: (id: string, n: number): string => `/api/pages/${encodeURIComponent(id)}/versions/${n}/bring-back`,
  /** Explore: every page the person may read and the links between them (the core's GET /api/graph, src/graph-api.ts). `place` is mine, company or team:<id>; none is every place. The core's own limit (2,000) is the default. */
  graphBase: '/api/graph',
  graph: (place: string | null): string => (place ? `/api/graph?${new URLSearchParams({ place })}` : '/api/graph'),
  /** The import: upload and list (the list is mine, newest first; `state` only when asked), the places it may go to, and one run with its items, commit, release, cancel (DELETE) and undo. */
  imports: '/api/imports',
  importRuns: (state: string): string => `/api/imports?${new URLSearchParams({ state })}`,
  importPlaces: '/api/imports/places',
  importOne: (id: string): string => `/api/imports/${encodeURIComponent(id)}`,
  /** Only the parameters the core knows: action, cursor, limit. */
  importItems: (id: string, o: { action: string | null; cursor: string | null; limit: number }): string => {
    const sp = new URLSearchParams();
    if (o.action) sp.set('action', o.action);
    if (o.cursor) sp.set('cursor', o.cursor);
    sp.set('limit', String(o.limit));
    return `/api/imports/${encodeURIComponent(id)}/items?${sp}`;
  },
  importCommit: (id: string): string => `/api/imports/${encodeURIComponent(id)}/commit`,
  importRelease: (id: string): string => `/api/imports/${encodeURIComponent(id)}/release`,
  importUndo: (id: string): string => `/api/imports/${encodeURIComponent(id)}/undo`,
  /** API.md 13. */
  setupStatus: '/api/setup-status',
  /** API.md 14: the brief of one day (a list of at most one), and a brief by id. Reading the second marks the brief as opened: only ever for a person who opens one. */
  briefsOn: (day: string) => `/api/briefs?date=${encodeURIComponent(day)}`,
  brief: (id: string) => `/api/briefs/${encodeURIComponent(id)}`,
} as const;
