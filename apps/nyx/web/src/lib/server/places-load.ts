import { redirect } from '@sveltejs/kit';
import { FLASH_NAME, readFlash } from '../flash.ts';
import { SECTION_ROWS, listHref, listView, readListQuery, type ListKind, type ListQuery } from '../places.ts';
import { W } from '../words.ts';
import { CoreError } from './core.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import { parsePlace, parsePlacePages } from './validate-places.ts';
import type { PlacePages, PublicShell } from './types.ts';

export type ListEvent = Parameters<typeof requireSession>[0] & {
  cookies: { get(n: string): string | undefined; delete(n: string, o: { path: string }): void };
  parent: () => Promise<{ shell: PublicShell }>;
};

/** The id of the person's own place: the first team, or the company. Empty for a person in no team. */
export const placeIdOf = (shell: PublicShell, kind: ListKind): string => (kind === 'team' ? shell.teamId : shell.companyId);

/** The core gives at most 100 rows at a time. */
const ROWS = 100;
/** The most rows read through by the cursor (the pages with no section, when they must be looked for). */
export const MAX_ROWS = 1_500;
/** Sections whose first rows are asked for by name run this many at a time. */
const PARALLEL = 4;
export type Core = ReturnType<typeof coreFor>;
type Ask = { q: string; owner: boolean; due: boolean; section: string | null; cursor: string | null; limit: number };

async function fetchPages(core: Core, id: string, ask: Ask): Promise<PlacePages> {
  const raw = await core.get(PATHS.placePages(id, ask));
  return checked(() => parsePlacePages(raw));
}
/** A read that goes wrong after the first one is not the whole list failing: what was read is shown, and the list says it is not all. Signed out still ends it. */
const spare = (e: unknown): true => {
  if (e instanceof CoreError && e.kind !== 'signed_out') return true;
  throw e;
};

/**
 * Reads on from `from` by the core's cursor, keeping the rows `keep` says it wants, until `done` says enough, the list ends, or MAX_ROWS rows have been read.
 * `capped` is set when it stopped with more to read, or when a read failed (what was read so far is kept).
 */
async function readOn(core: Core, id: string, ask: Ask, from: PlacePages, keep: (r: PlacePages['items'][number]) => boolean, done: (n: number) => boolean): Promise<{ rows: PlacePages['items']; capped: boolean }> {
  const rows = from.items.filter(keep);
  let last = from;
  let read = from.items.length;
  while (last.nextCursor && !done(rows.length) && read < MAX_ROWS) {
    try {
      last = await fetchPages(core, id, { ...ask, cursor: last.nextCursor });
    } catch (e) {
      return { rows, capped: spare(e) };
    }
    read += last.items.length;
    rows.push(...last.items.filter(keep));
  }
  return { rows, capped: last.nextCursor !== null && !done(rows.length) };
}

/**
 * The pages of one place for the words, the filter and the section: ONE read (a hundred rows). The sections that read did not show enough of are asked for by name,
 * five rows each, four at a time. The core cannot ask for the pages with no section by name, so they are looked for by reading on only when the first read did not
 * show them (and always for "See all" of them, `?other=1`). One section's "See all" is that section by name, with the core's cursor for its later rows.
 * Shared by the My team and Company lists and by the Explore tree.
 */
export async function readSectioned(core: Core, id: string, query: Pick<ListQuery, 'q' | 'filter' | 'section' | 'cursor' | 'other'>): Promise<PlacePages> {
  const ask: Ask = { q: query.q, owner: query.filter === 'yours', due: query.filter === 'due', section: query.section, cursor: query.section ? query.cursor : null, limit: ROWS };
  let pages = await fetchPages(core, id, ask);
  if (!query.section) {
    if (query.other) {
      const { rows, capped } = await readOn(core, id, ask, pages, (r) => r.section === null, () => false);
      pages = { ...pages, items: rows, nextCursor: null, capped };
    } else {
      const seen = (name: string | null) => pages.items.filter((r) => r.section === name).length;
      const enough = (s: { name: string | null; total: number }) => seen(s.name) >= Math.min(s.total, SECTION_ROWS);
      let capped = false;
      // every section the place lists that the one read did not show enough of: its first rows by name, four at a time
      const unseen = pages.sections.filter((s) => s.name !== null && s.total > 0 && !enough(s));
      for (let i = 0; i < unseen.length; i += PARALLEL) {
        const got = await Promise.all(unseen.slice(i, i + PARALLEL).map((s) => fetchPages(core, id, { ...ask, section: s.name, limit: SECTION_ROWS }).then((p) => ({ s, p }), (e: unknown) => ({ s, p: spare(e) && null }))));
        for (const { s, p } of got) {
          if (!p) capped = true;
          else pages = { ...pages, items: [...pages.items.filter((r) => r.section !== s.name), ...p.items] };
        }
      }
      // the pages with no section: read on from the first read until there are enough of them to show
      const none = pages.sections.find((s) => s.name === null);
      if (none && none.total > 0 && !enough(none)) {
        const want = Math.min(none.total, SECTION_ROWS);
        const first = await readOn(core, id, ask, pages, (r) => r.section === null, (n) => n >= want);
        pages = { ...pages, items: [...pages.items.filter((r) => r.section !== null), ...first.rows] };
        capped = capped || first.capped;
      }
      pages = { ...pages, nextCursor: null, capped };
    }
  }
  return pages;
}

/**
 * A list is asked for here, on the server: the place (header, counts, what the person may do), then its pages (readSectioned).
 * A person in no team has no team list: that is its own short screen. A place the person may not see is a 404 (the core says so).
 */
export async function loadList(event: ListEvent, kind: ListKind) {
  const session = requireSession(event);
  const { shell } = await event.parent();
  const query = readListQuery(event.url.searchParams);
  const id = placeIdOf(shell, kind);
  if (!id) return { screen: 'noteam' as const, kind };
  const core = coreFor(session);
  let view;
  try {
    const rawPlace = await core.get(PATHS.place(id));
    const info = checked(() => parsePlace(rawPlace));
    const pages = await readSectioned(core, id, query);
    view = listView(kind, info, pages, query);
  } catch (e) {
    // a cursor the core refuses (it runs out) is the first rows of the same section, with the words and the filter kept
    if (query.cursor && e instanceof CoreError && e.kind === 'bad_request') redirect(303, listHref(kind, { q: query.q, filter: query.filter, section: query.section }));
    failWith(e, event);
  }
  // the one-time note after a new page was sent for approval: said once, and only when the send left it (a cookie, never an address)
  const flash = readFlash(event.cookies.get(FLASH_NAME));
  if (flash?.kind === 'sent') event.cookies.delete(FLASH_NAME, { path: '/' });
  return { screen: 'list' as const, kind, view, q: query.q, section: query.section, filter: query.filter, sent: flash?.kind === 'sent' ? W.team.sent(kind, flash.who) : null };
}
