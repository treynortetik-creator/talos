// The list that carries the same pages and links as the graph: by place, then section, each page a link to its own screen with the pages it links to.
import { describe, expect, it } from 'vitest';
import { graphListView, graphPlaceParam } from '#lib/graph-list.ts';
import { parseGraph } from '#lib/server/validate-graph.ts';
import { graphAnswer } from '../mock/graph.ts';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const view = (graph = 'ok', shell = 'atlas') => graphListView(parseGraph(clone(graphAnswer(new URLSearchParams(), graph, shell).body)));
const href = (n: number): string => `/page/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('the list', () => {
  it('has Mine, then My team, then Company, named as the rest of the app names its places, and says how many pages are in each', () => {
    const v = view();
    expect(v.groups.map((g) => [g.kind, g.heading, g.total])).toEqual([['mine', 'Mine, only you can see this', '5 pages'], ['team', 'My team, Atlas', '7 pages'], ['company', 'Company, Example Co', '3 pages']]);
  });
  it('groups by section in order of name with the pages that have none last, and the pages by title', () => {
    const team = view().groups[1]!;
    expect(team.sections.map((s) => [s.name, s.pages.map((p) => p.title)])).toEqual([
      ['Phones', ['Old checklist', 'Phone greeting', 'Weekend cover']],
      ['Returns and refunds', ['Refund letters', 'Refund limits', 'Return labels']],
      ['Other pages', ['Team handbook']],
    ]);
  });
  it('makes each page a link to its own screen', () => {
    const p = view().groups[1]!.sections[1]!.pages[1]!;
    expect([p.title, p.href]).toEqual(['Refund limits', href(41)]);
  });
  it('lists the pages a page links to and the pages that link to it, each a link, with the number of links', () => {
    const p = view().groups[1]!.sections[1]!.pages[1]!;
    expect(p.linksTo).toEqual([{ title: 'Refund letters', href: href(42) }, { title: 'Refund policy', href: href(49) }]);
    expect(p.linkedFrom).toEqual([{ title: 'Order for the school hall', href: href(19) }, { title: 'Return labels', href: href(43) }]);
    expect(p.count).toBe('4 links');
  });
  it('has no fold-out for a page with no links', () => {
    const p = view().groups[1]!.sections[2]!.pages[0]!;
    expect([p.linksTo, p.linkedFrom, p.count]).toEqual([[], [], null]);
  });
  it('says one link with the singular', () => {
    const p = view().groups[1]!.sections[0]!.pages.find((x) => x.title === 'Old checklist')!;
    expect(p.count).toBe('1 link');
  });
  it('leaves a link out when its page is not drawn (the answer was cut), and keeps the rest', () => {
    const v = view('truncated');
    const all = v.groups.flatMap((g) => g.sections.flatMap((s) => s.pages));
    expect(all).toHaveLength(6);
    for (const p of all) for (const l of [...p.linksTo, ...p.linkedFrom]) expect(all.some((x) => x.href === l.href)).toBe(true);
  });
  it('says the summary: how many pages and links, and that some are not drawn', () => {
    expect(view().meta).toBe('15 pages, 13 links');
    expect(view().truncatedNote).toBeNull();
    const t = view('truncated');
    expect(t.meta).toMatch(/^6 of 15 pages, \d+ links?$/);
    expect(t.truncatedNote).toBe('Showing 6 of 15 pages: the ones with the most links.');
    expect(view('edgecut').edgesNote).toBe('Not every link is shown.');
    expect(view().edgesNote).toBeNull();
  });
  it('counts the places for the legend, in order, with a count for each', () => {
    expect(view().legend).toEqual([{ kind: 'mine', label: 'Mine', total: '5 pages' }, { kind: 'team', label: 'My team', total: '7 pages' }, { kind: 'company', label: 'Company', total: '3 pages' }]);
  });
  it('is empty with no pages', () => {
    const v = view('empty');
    expect(v.groups).toEqual([]);
    expect(v.empty).toBe(true);
    expect(view().empty).toBe(false);
  });
  it('leaves a place out when it has no pages, and shows each team the person belongs to as its own place', () => {
    expect(view('ok', 'noteam').groups.map((g) => g.kind)).toEqual(['mine', 'company']);
    const raw = clone(graphAnswer(new URLSearchParams(), 'ok', 'atlas').body) as { nodes: { place: { id: string; name: string } }[] };
    for (const n of raw.nodes.slice(0, 3)) if (n.place.name === 'Atlas') n.place = { ...n.place, id: '11111111-aaaa-4aaa-8aaa-000000000090', name: 'Yard' };
    const v = graphListView(parseGraph(raw));
    expect(v.groups.map((g) => g.heading).filter((h) => h.startsWith('My team'))).toEqual(expect.arrayContaining(['My team, Atlas']));
  });
  it('shows a title with markup as the text it is, and an empty title as Untitled', () => {
    const titles = view().groups[0]!.sections.flatMap((s) => s.pages.map((p) => p.title));
    expect(titles).toContain('Notes <img src=x onerror="window.__pwned=1"> and <b>more</b>');
    const raw = clone(graphAnswer(new URLSearchParams(), 'ok', 'atlas').body) as { nodes: { title: string }[] };
    raw.nodes[0]!.title = '‮\u0000';
    expect(graphListView(parseGraph(raw)).groups.flatMap((g) => g.sections.flatMap((s) => s.pages.map((p) => p.title)))).toContain('Untitled');
  });
});

describe('the place asked for in the address', () => {
  it('is mine, company or a team by its id; anything else is every place', () => {
    const U = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
    expect(['mine', 'company', `team:${U}`, 'Mine', 'team:x', `team:${U}x`, 'everything', '', null].map((v) => graphPlaceParam(v))).toEqual(['mine', 'company', `team:${U}`, null, null, null, null, null, null]);
  });
});
