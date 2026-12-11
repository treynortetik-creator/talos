// The graph answer, checked by hand: what a wrong shape ends as, and what a right one becomes (edges by page id become pairs of positions).
import { describe, expect, it } from 'vitest';
import { GRAPH_MAX_EDGES, GRAPH_MAX_NODES, cleanTitle, parseGraph } from '#lib/server/validate-graph.ts';
import { ShapeError } from '#lib/server/validate.ts';
import { graphAnswer } from '../mock/graph.ts';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The mock core's answer for Ana, which is the real core's shape. */
const good = (graph = 'ok', shell = 'atlas', qs = '') => clone(graphAnswer(new URLSearchParams(qs), graph, shell).body) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const fails = (v: unknown): string => {
  try {
    parseGraph(v);
  } catch (e) {
    expect(e).toBeInstanceOf(ShapeError);
    return (e as ShapeError).path;
  }
  throw new Error('expected a ShapeError');
};
const node = (id: string, title = id, kind = 'mine') => ({ id, title, place: { kind, id: kind === 'mine' ? 'mine' : 'x', name: kind === 'mine' ? 'Mine' : 'Atlas' }, section: null, review: null });

describe('a good answer', () => {
  it('keeps the nodes in the core\'s order and turns each edge into the positions of its two pages', () => {
    const g = parseGraph(good());
    expect(g.nodes).toHaveLength(15);
    expect(g.total).toBe(15);
    expect([g.truncated, g.edgesTruncated]).toEqual([false, false]);
    const at = (num: number) => g.nodes.findIndex((n) => n.id === `00000000-0000-4000-8000-${String(num).padStart(12, '0')}`);
    expect(g.edges).toContainEqual([at(41), at(42)]);
    expect(g.edges).toContainEqual([at(1), at(44)]);
    // the first node is the most linked one, as the core orders them
    expect(g.nodes[0]!.title).toBe('Refund policy');
  });
  it('drops a page\'s link to itself (it cannot be drawn) and keeps every other edge', () => {
    const raw = good();
    expect(raw.edges.some((e: { from: string; to: string }) => e.from === e.to)).toBe(true);
    const g = parseGraph(raw);
    expect(g.edges.every(([a, b]) => a !== b)).toBe(true);
    expect(g.edges).toHaveLength(raw.edges.length - 1);
  });
  it('reads the place, the section and the review of each page', () => {
    const g = parseGraph(good());
    const limits = g.nodes.find((n) => n.title === 'Refund limits')!;
    expect(limits).toEqual({ id: '00000000-0000-4000-8000-000000000041', title: 'Refund limits', place: { kind: 'team', id: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', name: 'Atlas' }, section: 'Returns and refunds', review: 'ok' });
    expect(g.nodes.find((n) => n.title === 'Team handbook')).toMatchObject({ section: null, review: null });
    expect(g.nodes.find((n) => n.title === 'Old checklist')!.review).toBe('late');
  });
  it('reads the cut variants and an empty answer', () => {
    expect(parseGraph(good('truncated'))).toMatchObject({ truncated: true, total: 15 });
    expect(parseGraph(good('truncated')).nodes).toHaveLength(6);
    expect(parseGraph(good('edgecut')).edgesTruncated).toBe(true);
    expect(parseGraph(good('empty'))).toEqual({ nodes: [], edges: [], total: 0, truncated: false, edgesTruncated: false });
  });
  it('reads the biggest answer the core makes: 2,000 pages and their links', () => {
    const g = parseGraph(good('big'));
    expect(g.nodes).toHaveLength(GRAPH_MAX_NODES);
    expect(g.edges).toHaveLength(6000);
  });
  it('is built from the fields it knows: what the core adds is not passed on', () => {
    const raw = good();
    raw.secret = 'x';
    raw.nodes[0].body = 'the page text';
    raw.nodes[0].place.extra = 1;
    const g = parseGraph(raw);
    expect(Object.keys(g).sort()).toEqual(['edges', 'edgesTruncated', 'nodes', 'total', 'truncated']);
    expect(Object.keys(g.nodes[0]!).sort()).toEqual(['id', 'place', 'review', 'section', 'title']);
    expect(Object.keys(g.nodes[0]!.place).sort()).toEqual(['id', 'kind', 'name']);
  });
});

describe('a wrong shape is a ShapeError that names the field', () => {
  it('not an object, no nodes, nodes that are not a list, a node that is not an object', () => {
    expect(fails(null)).toBe('graph');
    expect(fails([])).toBe('graph');
    expect(fails({ edges: [], total: 0, truncated: false, edges_truncated: false })).toBe('graph.nodes');
    expect(fails({ ...good(), nodes: 'many' })).toBe('graph.nodes');
    expect(fails({ ...good(), nodes: [1] })).toBe('graph.nodes[0]');
  });
  it('a node with no id, a title that is not text, a place of another kind, a section that is not text, a review of another status', () => {
    const base = good();
    const mut = (f: (n: Record<string, any>) => void) => { const g = clone(base); f(g.nodes[0]); return g; }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(fails(mut((n) => delete n.id))).toBe('graph.nodes[0].id');
    expect(fails(mut((n) => (n.id = '')))).toBe('graph.nodes[0].id');
    expect(fails(mut((n) => (n.title = 5)))).toBe('graph.nodes[0].title');
    expect(fails(mut((n) => (n.place.kind = 'elsewhere')))).toBe('graph.nodes[0].place.kind');
    expect(fails(mut((n) => delete n.place.name))).toBe('graph.nodes[0].place.name');
    expect(fails(mut((n) => (n.section = 4)))).toBe('graph.nodes[0].section');
    expect(fails(mut((n) => (n.review = { status: 'soon' })))).toBe('graph.nodes[0].review.status');
    expect(fails(mut((n) => delete n.review))).toBe('graph.nodes[0].review');
  });
  it('the same page twice', () => {
    const raw = { nodes: [node('a'), node('a')], edges: [], total: 2, truncated: false, edges_truncated: false };
    expect(fails(raw)).toBe('graph.nodes[1].id');
  });
  it('an edge to a page that is not in the answer, from one, or with no end', () => {
    const base = { nodes: [node('a'), node('b')], total: 2, truncated: false, edges_truncated: false };
    expect(fails({ ...base, edges: [{ from: 'a', to: 'z' }] })).toBe('graph.edges[0].to');
    expect(fails({ ...base, edges: [{ from: 'z', to: 'a' }] })).toBe('graph.edges[0].from');
    expect(fails({ ...base, edges: [{ from: 'a' }] })).toBe('graph.edges[0].to');
    expect(fails({ ...base, edges: [['a', 'b']] })).toBe('graph.edges[0]');
    expect(fails({ ...base, edges: 'none' })).toBe('graph.edges');
  });
  it('the same edge twice (the core says each pair once); a to-and-fro pair is two edges and is fine', () => {
    const base = { nodes: [node('a'), node('b')], total: 2, truncated: false, edges_truncated: false };
    expect(fails({ ...base, edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'b' }] })).toBe('graph.edges[1]');
    expect(parseGraph({ ...base, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] }).edges).toEqual([[0, 1], [1, 0]]);
  });
  it('more than the core\'s caps: 2,001 pages or 10,001 links', () => {
    const many = Array.from({ length: GRAPH_MAX_NODES + 1 }, (_, i) => node(`n${i}`));
    expect(fails({ nodes: many, edges: [], total: many.length, truncated: false, edges_truncated: false })).toBe('graph.nodes');
    const pair = Array.from({ length: 101 }, (_, i) => node(`n${i}`));
    const edges = Array.from({ length: GRAPH_MAX_EDGES + 1 }, (_, i) => ({ from: `n${Math.floor(i / 100)}`, to: `n${i % 100 === Math.floor(i / 100) ? 100 : i % 100}` }));
    expect(fails({ nodes: pair, edges, total: 101, truncated: false, edges_truncated: false })).toBe('graph.edges');
  });
  it('a total that is not a whole number or is less than the pages sent, and flags that are not true or false', () => {
    const base = good();
    expect(fails({ ...base, total: -1 })).toBe('graph.total');
    expect(fails({ ...base, total: 1.5 })).toBe('graph.total');
    expect(fails({ ...base, total: 3 })).toBe('graph.total');
    expect(fails({ ...base, truncated: 'no' })).toBe('graph.truncated');
    expect(fails({ ...base, edges_truncated: 0 })).toBe('graph.edges_truncated');
    expect(fails({ ...base, truncated: undefined })).toBe('graph.truncated');
  });
});

describe('titles are plain text', () => {
  it('has control and direction characters taken out, runs of space made one, and the ends trimmed', () => {
    expect(cleanTitle('  A\u0000B\u0007\tC\nD  ')).toBe('A B C D');
    expect(cleanTitle('x‮evil‬ y⁦z⁩ ‎w‏')).toBe('xevil yz w');
    expect(cleanTitle('\u0085\u009f\u007f')).toBe('');
    expect(cleanTitle('Plain  words')).toBe('Plain words');
  });
  it('keeps markup as the text it is (it is never put in a page as markup)', () => {
    expect(cleanTitle('<img src=x onerror=alert(1)> & "q"')).toBe('<img src=x onerror=alert(1)> & "q"');
  });
  it('is cut at 200 characters, on a whole character', () => {
    const t = cleanTitle(`${'a'.repeat(199)}\u{1F600}b`);
    expect([...t].length).toBeLessThanOrEqual(200);
    expect(t.endsWith('…')).toBe(true);
    expect(t).not.toMatch(/[\uD800-\uDBFF]$/);
  });
  it('is applied to every title in an answer, section and place names too', () => {
    const raw = good();
    raw.nodes[0].title = 'Bad‮title\u0000';
    raw.nodes[0].section = 'Sec‮tion';
    raw.nodes[0].place.name = 'At‮las';
    const n = parseGraph(raw).nodes[0]!;
    expect([n.title, n.section, n.place.name]).toEqual(['Badtitle', 'Section', 'Atlas']);
  });
});
