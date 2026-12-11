// What the pages-and-links view shows and says, apart from the 3D scene (pure, so the same code serves the list and the scene, and a test needs no three.js).
import type { GraphData, GraphNode } from './server/types-graph.ts';
import { W } from './words.ts';

export const PLACE_ORDER = ['mine', 'team', 'company'] as const;
type PlaceIndex = 0 | 1 | 2;

export interface GraphModel {
  nodes: GraphNode[];
  /** 0 Mine, 1 My team, 2 Company, for each page. */
  place: PlaceIndex[];
  edges: [number, number][];
  /** The pages each page links to, and the pages that link to it. */
  out: number[][];
  inn: number[][];
  /** The links touching a page, both ways. */
  degree: number[];
}

export function buildModel(d: GraphData): GraphModel {
  const out: number[][] = d.nodes.map(() => []);
  const inn: number[][] = d.nodes.map(() => []);
  for (const [a, b] of d.edges) {
    out[a]!.push(b);
    inn[b]!.push(a);
  }
  return {
    nodes: d.nodes,
    place: d.nodes.map((n) => PLACE_ORDER.indexOf(n.place.kind) as PlaceIndex),
    edges: d.edges,
    out,
    inn,
    degree: d.nodes.map((_, i) => out[i]!.length + inn[i]!.length),
  };
}

/** The pages a page links to or is linked from, once each, in the order of the answer. */
export const neighboursOf = (m: GraphModel, i: number): number[] => [...new Set([...m.out[i]!, ...m.inn[i]!])].sort((a, b) => a - b);

/** Pages per place: Mine, My team, Company. */
export function placeCounts(m: GraphModel): [number, number, number] {
  const c: [number, number, number] = [0, 0, 0];
  for (const p of m.place) c[p] += 1;
  return c;
}

/** Case and accents do not matter. */
const fold = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Pages whose title or section holds the words. */
export function matchesOf(m: GraphModel, q: string): Set<number> {
  const w = fold(q.trim());
  const out = new Set<number>();
  if (!w) return out;
  for (const [i, n] of m.nodes.entries()) if (fold(n.title).includes(w) || (n.section !== null && fold(n.section).includes(w))) out.add(i);
  return out;
}

export type Shown = { nodes: number[]; edges: [number, number][]; degree: Map<number, number> };

/** What is drawn: pages not in a hidden place; with words, the matches and the shown pages they link to or are linked from; the links between those. */
export function shownGraph(m: GraphModel, hiddenPlaces: ReadonlySet<number>, q: string): Shown {
  let keep = new Set(m.nodes.flatMap((_, i) => (hiddenPlaces.has(m.place[i]!) ? [] : [i])));
  if (q.trim()) {
    const hit = matchesOf(m, q);
    const near = new Set<number>();
    for (const [a, b] of m.edges) {
      if (hit.has(a) && keep.has(b)) near.add(b);
      if (hit.has(b) && keep.has(a)) near.add(a);
    }
    keep = new Set([...keep].filter((i) => hit.has(i) || near.has(i)));
  }
  const edges = m.edges.filter(([a, b]) => keep.has(a) && keep.has(b));
  const degree = new Map<number, number>();
  for (const [a, b] of edges) {
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }
  return { nodes: [...keep], edges, degree };
}

/**
 * Which pages get a text label: the most linked ones, the hovered one, the chosen one with its neighbours, and the search matches while there are few of them.
 * Every other page is a disc only, which keeps 2,000 pages cheap to draw.
 */
export function labelled(shown: Shown, o: { hovered: number | null; chosen: number | null; matches: ReadonlySet<number>; neighbours: ReadonlySet<number>; top: number }): Set<number> {
  const inShown = new Set(shown.nodes);
  const out = new Set<number>();
  const ranked = [...shown.nodes].sort((a, b) => (shown.degree.get(b) ?? 0) - (shown.degree.get(a) ?? 0) || a - b);
  for (const i of ranked.slice(0, o.top)) out.add(i);
  if (o.hovered !== null && inShown.has(o.hovered)) out.add(o.hovered);
  if (o.chosen !== null && inShown.has(o.chosen)) {
    out.add(o.chosen);
    for (const i of o.neighbours) if (inShown.has(i)) out.add(i);
  }
  if (o.matches.size <= 50) for (const i of o.matches) if (inShown.has(i)) out.add(i);
  return out;
}

/** The radius of a page's disc: linked pages are bigger. */
export const radius = (degree: number): number => 1 + Math.cbrt(1.5 + Math.sqrt(degree)) * 3.2;

const TRAIL_MAX = 50;
/**
 * Moving by the arrow keys. Forward goes to a page the chosen one links to or is linked from (one not visited on this trail first, in the order of their titles) and
 * remembers where it came from; back goes to the page it came from. With nothing chosen, forward picks the most linked shown page. A page with no links stays put.
 */
export function stepLinked(m: GraphModel, shown: Shown, chosen: number | null, trail: number[], dir: 1 | -1): { chosen: number | null; trail: number[] } {
  const inShown = new Set(shown.nodes);
  if (chosen === null) {
    if (dir < 0) return { chosen: null, trail: [] };
    const first = [...shown.nodes].sort((a, b) => (shown.degree.get(b) ?? 0) - (shown.degree.get(a) ?? 0) || a - b)[0];
    return { chosen: first ?? null, trail: [] };
  }
  if (dir < 0) {
    const back = trail.filter((i) => inShown.has(i));
    const to = back[back.length - 1];
    return to === undefined ? { chosen, trail: [] } : { chosen: to, trail: back.slice(0, -1) };
  }
  const near = neighboursOf(m, chosen).filter((i) => inShown.has(i)).sort((a, b) => m.nodes[a]!.title.localeCompare(m.nodes[b]!.title) || a - b);
  if (near.length === 0) return { chosen, trail };
  const next = near.find((i) => !trail.includes(i)) ?? near[0]!;
  return { chosen: next, trail: [...trail, chosen].slice(-TRAIL_MAX) };
}

const PLACE_LABEL = [W.nav.mine, W.nav.team, W.nav.company] as const;
/** What is said aloud when the graph is first drawn. */
export function sayLoaded(m: GraphModel): string {
  const c = placeCounts(m);
  return W.explore.say.loaded(m.nodes.length, m.edges.length, c[0], c[1], c[2]);
}
/** What is said aloud when a page is chosen: its title, its place, and how many pages it links to and is linked from. */
export function sayChosen(m: GraphModel, i: number): string {
  return W.explore.say.chosen(W.titleOf(m.nodes[i]!.title), PLACE_LABEL[m.place[i]!], new Set(m.out[i]).size, new Set(m.inn[i]).size);
}
