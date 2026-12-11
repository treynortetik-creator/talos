import { error, redirect } from '@sveltejs/kit';
import { exploreHref, exploreView, readExploreQuery, type PlaceKey } from '../explore.ts';
import { CoreError } from './core.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { readSectioned, type ListEvent } from './places-load.ts';

/** With the Explore switch off (NYX_GRAPH=off) there is no such screen: the shell's 404, as for any address that is nothing. */
export function exploreAllowed(on: boolean): void {
  if (!on) error(404, { message: 'failed' });
}

const ORDER: PlaceKey[] = ['mine', 'team', 'company'];

/**
 * The tree is asked for here, on the server, never from the browser: the person's three places, each as the My team and Company lists read theirs (the first rows of
 * every section, "See all" by name). A person in no team has no team place. "See all" of a section reads that one place. Nothing here is a new route of the core.
 */
export async function loadExplore(event: ListEvent) {
  const session = requireSession(event);
  const { shell } = await event.parent();
  const query = readExploreQuery(event.url.searchParams);
  const ids: Record<PlaceKey, string> = { mine: 'mine', team: shell.teamId, company: shell.companyId };
  const wanted = ORDER.filter((k) => (query.place === null || query.place === k) && ids[k] !== '');
  const core = coreFor(session);
  let view;
  try {
    // (a place asked for by name that the person has none of is a place that is not there)
    if (query.place && wanted.length === 0) throw new CoreError('not_found');
    const read = await Promise.all(wanted.map(async (key) => ({ key, pages: await readSectioned(core, ids[key], { q: query.q, filter: 'all', section: query.section, cursor: query.cursor, other: query.other }) })));
    view = checked(() => exploreView(read, query, { team: shell.team, company: shell.company }));
  } catch (e) {
    // a cursor the core refuses (it runs out) is the first rows of the same section, with the words kept
    if (query.cursor && e instanceof CoreError && e.kind === 'bad_request') redirect(303, exploreHref({ q: query.q, place: query.place, section: query.section, other: query.other }));
    failWith(e, event);
  }
  return { view, q: query.q };
}
