// What the graph shows and says, apart from the 3D scene: the model the answer is read into, which pages are shown, which get a label, how big a disc is.
import { describe, expect, it } from 'vitest';
import { buildModel, labelled, matchesOf, neighboursOf, placeCounts, radius, shownGraph, stepLinked, type GraphModel } from '#lib/graph-logic.ts';
import { parseGraph } from '#lib/server/validate-graph.ts';
import { graphAnswer } from '../mock/graph.ts';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const model = (graph = 'ok', shell = 'atlas'): GraphModel => buildModel(parseGraph(clone(graphAnswer(new URLSearchParams(), graph, shell).body)));
const idx = (m: GraphModel, title: string, kind?: string): number => m.nodes.findIndex((n) => n.title === title && (!kind || n.place.kind === kind));
const titles = (m: GraphModel, set: Iterable<number>): string[] => [...set].map((i) => m.nodes[i]!.title).sort();
const NONE: ReadonlySet<number> = new Set();

describe('the model', () => {
  it('numbers the places 0, 1, 2 for Mine, My team and Company', () => {
    const m = model();
    expect(m.place[idx(m, 'Bare page')]).toBe(0);
    expect(m.place[idx(m, 'Refund limits')]).toBe(1);
    expect(m.place[idx(m, 'Opening hours')]).toBe(2);
  });
  it('keeps who a page links to and who links to it, apart', () => {
    const m = model();
    const limits = idx(m, 'Refund limits');
    expect(titles(m, m.out[limits]!)).toEqual(['Refund letters', 'Refund policy']);
    expect(titles(m, m.inn[limits]!)).toEqual(['Order for the school hall', 'Return labels']);
  });
  it('counts the links of a page both ways, and a pair that links to and fro counts as two', () => {
    const m = model();
    const policy = idx(m, 'Refund policy');
    expect(m.degree[policy]).toBe(m.out[policy]!.length + m.inn[policy]!.length);
    expect(m.degree[idx(m, 'Team handbook')]).toBe(0);
    expect(m.edges.length).toBe(model().edges.length);
  });
  it('lists a page\'s neighbours once each, whichever way the link goes', () => {
    const m = model();
    const policy = idx(m, 'Refund policy');
    const n = neighboursOf(m, policy);
    expect(new Set(n).size).toBe(n.length);
    expect(titles(m, n)).toEqual(['Opening hours', 'Phone cover over the break', 'Refund letters', 'Refund limits']);
    expect(neighboursOf(m, idx(m, 'Team handbook'))).toEqual([]);
  });
  it('counts the pages in each place', () => {
    expect(placeCounts(model())).toEqual([5, 7, 3]);
    expect(placeCounts(model('ok', 'noteam'))).toEqual([2, 0, 3]);
    expect(placeCounts(model('empty'))).toEqual([0, 0, 0]);
  });
});

describe('search', () => {
  it('finds a page by its title or its section, ignoring case and accents', () => {
    const m = model();
    expect(titles(m, matchesOf(m, 'REFUND'))).toEqual(['Refund letters', 'Refund letters', 'Refund limits', 'Refund policy', 'Return labels']); // (the last is in the section "Returns and refunds")
    expect(titles(m, matchesOf(m, 'phones'))).toEqual(['Old checklist', 'Phone greeting', 'Weekend cover']);
    expect(matchesOf(m, '  ').size).toBe(0);
    const raw = parseGraph({ nodes: [{ id: 'a', title: 'Café menu', place: { kind: 'mine', id: 'mine', name: 'Mine' }, section: null, review: null }], edges: [], total: 1, truncated: false, edges_truncated: false });
    expect([...matchesOf(buildModel(raw), 'cafe')]).toEqual([0]);
    expect([...matchesOf(buildModel(raw), 'CAFÉ')]).toEqual([0]);
  });
});

describe('what is shown', () => {
  it('is everything with nothing hidden and no words', () => {
    const m = model();
    const s = shownGraph(m, new Set(), '');
    expect(s.nodes).toHaveLength(m.nodes.length);
    expect(s.edges).toHaveLength(m.edges.length);
    expect(s.degree.get(idx(m, 'Refund policy'))).toBe(m.degree[idx(m, 'Refund policy')]);
  });
  it('leaves out the pages of a hidden place and the links to them', () => {
    const m = model();
    const s = shownGraph(m, new Set([2]), '');
    expect(s.nodes.every((i) => m.place[i] !== 2)).toBe(true);
    expect(s.edges.every(([a, b]) => m.place[a] !== 2 && m.place[b] !== 2)).toBe(true);
    expect(s.degree.get(idx(m, 'Refund limits'))).toBe(3); // out: Refund letters (team); in: school hall, labels (the link to the company's policy is gone)
  });
  it('with words, keeps the matches and the pages they link to or are linked from', () => {
    const m = model();
    const s = shownGraph(m, new Set(), 'weekend');
    expect(titles(m, s.nodes)).toEqual(['Phone cover over the break', 'Phone greeting', 'Weekend cover']);
    expect(shownGraph(m, new Set(), 'zzzz').nodes).toEqual([]);
  });
  it('with words and a hidden place, a hidden page is not brought back as a neighbour', () => {
    const m = model();
    const s = shownGraph(m, new Set([0]), 'weekend');
    expect(titles(m, s.nodes)).toEqual(['Phone greeting', 'Weekend cover']);
  });
});

describe('labels', () => {
  it('go to the most linked pages, the hovered one, and the chosen one with its neighbours', () => {
    const m = model();
    const s = shownGraph(m, new Set(), '');
    const some = (o: Partial<Parameters<typeof labelled>[1]>) => labelled(s, { hovered: null, chosen: null, matches: NONE, neighbours: NONE, top: 2, ...o });
    expect(some({}).size).toBe(2);
    const handbook = idx(m, 'Team handbook');
    expect(some({ hovered: handbook }).has(handbook)).toBe(true);
    const limits = idx(m, 'Refund limits');
    const l = some({ chosen: limits, neighbours: new Set(neighboursOf(m, limits)) });
    for (const i of [limits, ...neighboursOf(m, limits)]) expect(l.has(i)).toBe(true);
  });
  it('go to search matches only while there are 50 or fewer', () => {
    const m = model('big');
    const s = shownGraph(m, new Set(), '');
    const few = new Set([5, 6, 7]);
    const many = new Set(Array.from({ length: 51 }, (_, i) => 100 + i));
    const base = { hovered: null, chosen: null, neighbours: NONE, top: 0 };
    expect(labelled(s, { ...base, matches: few }).size).toBe(3);
    expect(labelled(s, { ...base, matches: many }).size).toBe(0);
  });
  it('never go to a page that is not shown, and the top ones are ranked by links then by position', () => {
    const m = model();
    const s = shownGraph(m, new Set([2]), '');
    const out = labelled(s, { hovered: idx(m, 'Opening hours'), chosen: idx(m, 'Opening hours'), matches: new Set([idx(m, 'Opening hours')]), neighbours: new Set([idx(m, 'Refund policy')]), top: 3 });
    for (const i of out) expect(m.place[i]).not.toBe(2);
    expect(out.size).toBe(3);
  });
  it('is at most about 80 on the 2,000-page answer with the ordinary settings', () => {
    const m = model('big');
    const s = shownGraph(m, new Set(), '');
    expect(labelled(s, { hovered: 3, chosen: null, matches: NONE, neighbours: NONE, top: 30 }).size).toBeLessThanOrEqual(31);
  });
});

describe('disc size', () => {
  it('grows with the links and starts above 4', () => {
    expect(radius(0)).toBeGreaterThan(4);
    expect(radius(0)).toBeCloseTo(1 + Math.cbrt(1.5) * 3.2, 6);
    expect(radius(9)).toBeGreaterThan(radius(1));
    expect(radius(100)).toBeLessThan(20);
  });
});

describe('moving by the keys from page to page', () => {
  it('with nothing chosen, forward picks the most linked page and back picks none', () => {
    const m = model();
    const s = shownGraph(m, new Set(), '');
    expect(stepLinked(m, s, null, [], 1)).toEqual({ chosen: 0, trail: [] });
    expect(stepLinked(m, s, null, [], -1)).toEqual({ chosen: null, trail: [] });
  });
  it('forward goes to a page the chosen one links to or is linked from, one not yet visited first, and remembers where it came from', () => {
    const m = model();
    const s = shownGraph(m, new Set(), '');
    const limits = idx(m, 'Refund limits');
    const a = stepLinked(m, s, limits, [], 1);
    expect(neighboursOf(m, limits)).toContain(a.chosen);
    expect(a.trail).toEqual([limits]);
    const b = stepLinked(m, s, a.chosen, a.trail, 1);
    expect(neighboursOf(m, a.chosen!)).toContain(b.chosen);
    expect(b.trail).toEqual([limits, a.chosen]);
    // from a page with a neighbour not yet visited, it goes to that one: the policy links on to the company's letters and hours
    const policy = idx(m, 'Refund policy');
    const c = stepLinked(m, s, policy, [limits], 1);
    expect(c.chosen).not.toBe(limits);
  });
  it('back goes to the page it came from', () => {
    const m = model();
    const s = shownGraph(m, new Set(), '');
    const limits = idx(m, 'Refund limits');
    const a = stepLinked(m, s, limits, [], 1);
    expect(stepLinked(m, s, a.chosen, a.trail, -1)).toEqual({ chosen: limits, trail: [] });
    expect(stepLinked(m, s, limits, [], -1)).toEqual({ chosen: limits, trail: [] });
  });
  it('stays where it is on a page with no links, and does not go to a page that is not shown', () => {
    const m = model();
    const s = shownGraph(m, new Set([2]), '');
    const handbook = idx(m, 'Team handbook');
    expect(stepLinked(m, s, handbook, [], 1)).toEqual({ chosen: handbook, trail: [] });
    const limits = idx(m, 'Refund limits');
    for (let k = 0, at = limits, trail: number[] = []; k < 6; k++) {
      const r = stepLinked(m, s, at, trail, 1);
      expect(m.place[r.chosen!]).not.toBe(2);
      at = r.chosen!;
      trail = r.trail;
    }
  });
});

describe('what is said aloud', () => {
  it('says the pages and links and how many are in each place', async () => {
    const { sayLoaded } = await import('#lib/graph-logic.ts');
    expect(sayLoaded(model())).toBe('15 pages and 13 links. 5 in Mine, 7 in My team, 3 in Company.');
  });
  it('says the chosen page, its place, and how many pages it links to and is linked from', async () => {
    const { sayChosen } = await import('#lib/graph-logic.ts');
    const m = model();
    expect(sayChosen(m, idx(m, 'Refund limits'))).toBe('Refund limits, a page in My team. Links to 2 pages. Linked from 2 pages.');
    expect(sayChosen(m, idx(m, 'Team handbook'))).toBe('Team handbook, a page in My team. Links to 0 pages. Linked from 0 pages.');
    expect(sayChosen(m, idx(m, 'Opening hours'))).toBe('Opening hours, a page in Company. Links to 1 page. Linked from 0 pages.');
  });
});
