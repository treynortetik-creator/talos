// The mock core's GET /api/graph, in the REAL core's shape (src/graph-api.ts): nodes { id, title, place { kind, id, name }, section, review { status } | null }, ordered by
// most links first and then title; edges { from, to } by page id (a page linking to itself is { from: a, to: a }); total, truncated, edges_truncated. Per-reader: the caller's own
// Mine pages and the places they belong to, never another person's Mine. The same refusals: 400 on a bad place or limit, 404 for a team the caller is not in, 429 busy,
// 503 graph_slow, 422 too_large. Neutral names: Ana, Ben, team Atlas, company Example Co.
import { COMPANY_ID, ME_STATES, P, TEAM_ID, type MockJson } from './fixtures.ts';

type J = MockJson;
type Kind = 'mine' | 'team' | 'company';
interface N { id: string; title: string; kind: Kind; section: string | null; review: string | null }
type Pair = [string, string];

const n = (num: number, title: string, kind: Kind, section: string | null = null, review: string | null = null): N => ({ id: P(num), title, kind, section, review });
/** The pages of the team Atlas and the company, the same for everyone who may read them (the ids are the page fixtures', so a page opens). */
const TEAM: N[] = [
  n(41, 'Refund limits', 'team', 'Returns and refunds', 'ok'), n(42, 'Refund letters', 'team', 'Returns and refunds', 'due_soon'), n(43, 'Return labels', 'team', 'Returns and refunds'),
  n(44, 'Weekend cover', 'team', 'Phones'), n(45, 'Phone greeting', 'team', 'Phones', 'due_soon'), n(46, 'Old checklist', 'team', 'Phones', 'late'), n(47, 'Team handbook', 'team'),
];
const COMPANY: N[] = [n(48, 'Opening hours', 'company', 'Basics'), n(49, 'Refund policy', 'company'), n(50, 'Refund letters', 'company')];
/** Ana's own pages: one has markup in its title, and is on no link. */
const ANA: N[] = [
  n(1, 'Phone cover over the break', 'mine', 'Work'), n(5, 'Notes on how I work', 'mine', 'Work'), n(19, 'Order for the school hall', 'mine', 'Orders'), n(6, 'Bare page', 'mine'),
  n(55, 'Notes <img src=x onerror="window.__pwned=1"> and <b>more</b>', 'mine'),
];
/** Everyone else's own pages are their own: a person who is not Ana has pages of that person's name and none of Ana's. */
const OTHER = (name: string): N[] => [n(81, `${name} private note one`, 'mine', 'Private'), n(82, `${name} private note two`, 'mine', 'Private')];
const SHARED: Pair[] = [
  [P(41), P(42)], [P(41), P(49)], [P(42), P(50)], [P(43), P(41)], [P(44), P(45)], [P(45), P(46)], [P(49), P(50)], [P(50), P(49)], [P(47), P(47)], [P(48), P(49)],
];
const ANA_EDGES: Pair[] = [[P(1), P(44)], [P(1), P(49)], [P(5), P(1)], [P(19), P(41)]];
const OTHER_EDGES: Pair[] = [[P(81), P(41)], [P(82), P(81)], [P(81), P(82)]];

const e = (status: number, code: string, message = 'secret detail', extra: J = {}, headers: Record<string, string> = {}) => ({ status, body: { error: { code, message, ...extra } }, headers });
let calls = 0;
export const resetGraph = (): void => {
  calls = 0;
};
/** How many times /api/graph was asked since the state was set. */
export const graphCalls = (): number => calls;

/** 2,000 pages in the three places and 6,000 links between them, made by a seeded function (the same every time). */
function big(): { nodes: N[]; edges: Pair[] } {
  let s = 12345;
  const rnd = (): number => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const kinds: Kind[] = ['mine', 'team', 'company'];
  const nodes = Array.from({ length: 2000 }, (_, i): N => n(1000 + i, `Page ${String(i + 1).padStart(4, '0')}`, kinds[i % 3]!, `Section ${(i % 7) + 1}`));
  const seen = new Set<string>();
  const edges: Pair[] = [];
  while (edges.length < 6000) {
    // a few hubs: low numbers are picked more often
    const a = Math.floor(rnd() * rnd() * 2000);
    const b = Math.floor(rnd() * 2000);
    // a team page never links to Mine; a company page only to the company (the real core's rule)
    const [x, y] = [nodes[a]!, nodes[b]!];
    if (a === b || seen.has(`${a}>${b}`) || (x.kind === 'team' && y.kind === 'mine') || (x.kind === 'company' && y.kind !== 'company')) continue;
    seen.add(`${a}>${b}`);
    edges.push([x.id, y.id]);
  }
  return { nodes, edges };
}

export function graphAnswer(qs: URLSearchParams, graph: string, shell: string): { status: number; body: unknown; headers: Record<string, string> } {
  calls += 1;
  if (graph === 'down') return e(503, 'unavailable');
  if (graph === 'busy' || (graph === 'busyonce' && calls === 1)) return e(429, 'busy', 'Wait for your last request to finish.', {}, { 'retry-after': '0' });
  if (graph === 'busy2') return e(429, 'busy', 'Wait for your last request to finish.', {}, { 'retry-after': '2' });
  if (graph === 'slow') return e(503, 'graph_slow', 'Try again in a moment.', {}, { 'retry-after': '5' });
  if (graph === 'toolarge') return e(422, 'too_large', 'There is too much here to draw as one graph. Ask for one place at a time.', { counts: { pages: 12_000, link_words: 61_000 }, max: { pages: 10_000, link_words: 50_000 } });
  if (graph === 'garbled') return { status: 200, body: { nodes: 'many', edges: [] }, headers: {} };
  for (const k of qs.keys()) if (!['place', 'limit'].includes(k)) return e(400, 'bad_request');
  const me = (ME_STATES[shell] ?? ME_STATES.default) as J;
  const team = (me.teams as J[])[0] as J | undefined;
  const limit = qs.get('limit');
  if (limit !== null && (!/^\d{1,6}$/.test(limit) || +limit < 1 || +limit > 2000)) return e(400, 'validation_failed');
  const place = qs.get('place');
  let want: Kind[] = ['mine', 'team', 'company'];
  if (place !== null) {
    if (place === 'mine') want = ['mine'];
    else if (place === 'company' || place === `team:${COMPANY_ID}`) want = ['company'];
    else if (/^team:[0-9a-f-]{36}$/.test(place)) {
      if (place.slice(5) !== TEAM_ID || !team) return e(404, 'not_found');
      want = ['team'];
    } else return e(400, 'validation_failed');
  }
  let nodes: N[]; let edges: Pair[];
  if (graph === 'big') ({ nodes, edges } = big());
  else {
    const mine = me.display_name === 'Ana' ? ANA : OTHER(me.display_name);
    nodes = [...mine, ...(team ? TEAM : []), ...COMPANY];
    edges = [...SHARED, ...(me.display_name === 'Ana' ? ANA_EDGES : OTHER_EDGES)];
    if (graph === 'empty') { nodes = []; edges = []; }
  }
  nodes = nodes.filter((x) => want.includes(x.kind));
  const have = new Set(nodes.map((x) => x.id));
  edges = edges.filter(([a, b]) => have.has(a) && have.has(b));
  const degree = new Map<string, number>();
  for (const [a, b] of edges) if (a !== b) { degree.set(a, (degree.get(a) ?? 0) + 1); degree.set(b, (degree.get(b) ?? 0) + 1); }
  nodes = [...nodes].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.title.toLowerCase().localeCompare(b.title.toLowerCase()) || (a.id < b.id ? -1 : 1));
  const total = nodes.length;
  const cap = graph === 'truncated' ? 6 : Number(limit ?? 2000);
  nodes = nodes.slice(0, cap);
  const kept = new Set(nodes.map((x) => x.id));
  edges = edges.filter(([a, b]) => kept.has(a) && kept.has(b));
  const placeOf = (k: Kind): J => (k === 'mine' ? { kind: 'mine', id: 'mine', name: 'Mine' } : k === 'company' ? { kind: 'company', id: COMPANY_ID, name: me.company.name } : { kind: 'team', id: TEAM_ID, name: team!.name });
  return {
    status: 200,
    headers: {},
    body: {
      nodes: nodes.map((x) => ({ id: x.id, title: x.title, place: placeOf(x.kind), section: x.section, review: x.review ? { status: x.review } : null })),
      edges: edges.map(([from, to]) => ({ from, to })), total, truncated: total > nodes.length, edges_truncated: graph === 'edgecut',
    },
  };
}
