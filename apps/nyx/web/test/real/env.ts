// Which groups of the real-core tests run: NYX_REAL_ROUTES is a comma list of home, page, search, team, reviews, history, graph, import, signin, consent. A name that is not there is an error;
// a group that is not listed is reported skipped. It must be set: unset or empty is an error (a run that skipped everything would look green and prove nothing).
export const GROUPS = ['home', 'page', 'search', 'team', 'reviews', 'history', 'graph', 'import', 'signin', 'consent'] as const;
export type Group = (typeof GROUPS)[number];

export function listed(): Set<Group> {
  const raw = (process.env.NYX_REAL_ROUTES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (raw.length === 0) throw new Error(`NYX_REAL_ROUTES is required: set NYX_REAL_ROUTES=${GROUPS.join(',')} (or the groups to run)`);
  for (const name of raw) if (!GROUPS.includes(name as Group)) throw new Error(`NYX_REAL_ROUTES: unknown name "${name}" (use ${GROUPS.join(', ')})`);
  return new Set(raw as Group[]);
}

/** For `test.skip(skipUnless('home'))`-style use at the top of a file. */
export const isListed = (g: Group): boolean => listed().has(g);

/** The cookie the core sets for this address. */
export const cookieName = (base: string): string => (new URL(base).protocol === 'https:' ? '__Host-nyx' : 'nyx_dev');
