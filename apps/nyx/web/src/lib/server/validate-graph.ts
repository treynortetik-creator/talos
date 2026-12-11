// GET /api/graph (src/graph-api.ts, which wins over any plan), checked by hand like every answer of the core. A wrong shape is a ShapeError, never a half-drawn graph:
// an edge to a page that is not in the answer, a page twice or an edge twice means the answer is not to be trusted, and nothing of it is drawn.
import { bad, id, int, list, nullable, oneOf, rec, str } from './validate.ts';
import type { GraphData, GraphNode, GraphPlaceKind } from './types-graph.ts';

/** The core's caps: at most this many pages and links in one answer. */
export const GRAPH_MAX_NODES = 2_000;
export const GRAPH_MAX_EDGES = 10_000;
const TITLE_MAX = 200;
const KINDS = ['mine', 'team', 'company'] as const satisfies readonly GraphPlaceKind[];

// C0 and C1 controls and DEL are a space; the characters that turn text round (the marks, embeddings, overrides and isolates) are nothing at all
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Plain text for a title, a section or a place: nothing that is a control or turns text round, runs of space made one, trimmed, and at most 200 characters on a whole character. */
export function cleanTitle(t: string, max = TITLE_MAX): string {
  const s = t.replace(TURNS, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}
const text = (v: unknown, path: string, max = 500): string => cleanTitle(str(v, path, 1_000), max);

function node(v: unknown, path: string): GraphNode {
  const o = rec(v, path);
  const p = rec(o.place, `${path}.place`);
  const r = o.review === undefined ? bad(`${path}.review`) : nullable(o.review, (x) => oneOf(rec(x, `${path}.review`).status, ['ok', 'due_soon', 'late'] as const, `${path}.review.status`));
  return {
    id: id(o.id, `${path}.id`),
    title: text(o.title, `${path}.title`, TITLE_MAX),
    place: { kind: oneOf(p.kind, KINDS, `${path}.place.kind`), id: id(p.id, `${path}.place.id`), name: text(p.name, `${path}.place.name`) },
    section: o.section === undefined ? bad(`${path}.section`) : nullable(o.section, (x) => text(x, `${path}.section`)),
    review: r,
  };
}

export function parseGraph(v: unknown): GraphData {
  const o = rec(v, 'graph');
  if (Array.isArray(o.nodes) && o.nodes.length > GRAPH_MAX_NODES) bad('graph.nodes');
  if (Array.isArray(o.edges) && o.edges.length > GRAPH_MAX_EDGES) bad('graph.edges');
  const nodes = list(o.nodes, 'graph.nodes', node, GRAPH_MAX_NODES);
  const at = new Map<string, number>();
  for (const [i, n] of nodes.entries()) {
    if (at.has(n.id)) bad(`graph.nodes[${i}].id`);
    at.set(n.id, i);
  }
  const seen = new Set<string>();
  const edges: [number, number][] = [];
  for (const [i, e] of list(o.edges, 'graph.edges', (x, p) => rec(x, p), GRAPH_MAX_EDGES).entries()) {
    const path = `graph.edges[${i}]`;
    const from = at.get(id(e.from, `${path}.from`) );
    const to = at.get(id(e.to, `${path}.to`));
    if (from === undefined) bad(`${path}.from`);
    if (to === undefined) bad(`${path}.to`);
    if (seen.has(`${from}>${to}`)) bad(path);
    seen.add(`${from}>${to}`);
    // a page that links to itself is an edge the core lists; there is nothing to draw
    if (from !== to) edges.push([from as number, to as number]);
  }
  const total = int(o.total, 'graph.total');
  if (total < nodes.length) bad('graph.total');
  const flag = (x: unknown, path: string): boolean => (typeof x === 'boolean' ? x : bad(path));
  return { nodes, edges, total, truncated: flag(o.truncated, 'graph.truncated'), edgesTruncated: flag(o.edges_truncated, 'graph.edges_truncated') };
}
