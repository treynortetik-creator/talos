// The Explore tree's view: what the address asks for, and what the three places' answers make of it. The answers are the mock core's, in the real core's shape.
import { describe, expect, it } from 'vitest';
import { exploreHref, exploreView, readExploreQuery } from '#lib/explore.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parsePlacePages } from '#lib/server/validate-places.ts';
import { pagesAnswer } from '../mock/places.ts';

const TEAM = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const COMPANY = '00000000-0000-0000-0000-00000000c0c0';
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const q = (s = '') => readExploreQuery(new URLSearchParams(s));
const NAMES = { team: 'Atlas', company: 'Example Co' };
/** What the load would read for a place, as the mock core answers it. */
const read = (id: string, web = '', lists = 'ok') => {
  const w = q(web);
  const asked = new URL(PATHS.placePages(id, { q: w.q, owner: false, due: false, section: w.section, cursor: w.cursor, limit: 100 }), 'http://x').searchParams;
  return parsePlacePages(clone(pagesAnswer(id, asked, 'atlas', lists).body));
};
const all = (web = '', lists = 'ok') => exploreView([
  { key: 'mine', pages: read('mine', web, lists) }, { key: 'team', pages: read(TEAM, web, lists) }, { key: 'company', pages: read(COMPANY, web, lists) },
], q(web), NAMES);

describe('the address', () => {
  it('has no parameters for the plain tree, and keeps only the ones in force, in one order', () => {
    expect(exploreHref()).toBe('/explore');
    expect(exploreHref({ q: 'refund' })).toBe('/explore?q=refund');
    expect(exploreHref({ q: 'a&b', place: 'team', section: 'Returns and refunds' })).toBe('/explore?q=a%26b&place=team&section=Returns+and+refunds');
    expect(exploreHref({ place: 'company', other: true })).toBe('/explore?place=company&other=1');
    expect(exploreHref({ place: 'team', section: 'Phones', other: true, cursor: 'abc_-' })).toBe('/explore?place=team&section=Phones&cursor=abc_-');
  });
  it('is read as trimmed words, one place, a section and a cursor; anything else is ignored', () => {
    expect(q()).toEqual({ q: '', place: null, section: null, cursor: null, other: false });
    expect(q('q=%20refund%20&place=team&section=Phones&cursor=abc')).toEqual({ q: 'refund', place: 'team', section: 'Phones', cursor: 'abc', other: false });
    expect(q('place=elsewhere').place).toBeNull();
    expect(q('place=mine').place).toBe('mine');
    expect(q('place=company&other=1')).toMatchObject({ place: 'company', other: true });
    // a section or "other" with no place says nothing: the tree shows every place
    expect(q('section=Phones')).toMatchObject({ place: null, section: null, other: false });
    expect(q('other=1')).toMatchObject({ place: null, other: false });
  });
});

describe('the tree', () => {
  it('has Mine, then My team, then Company, each named as the page names its place', () => {
    const v = all();
    expect(v.places.map((p) => [p.key, p.heading])).toEqual([['mine', 'Mine, only you can see this'], ['team', 'My team, Atlas'], ['company', 'Company, Example Co']]);
    expect(v.places.map((p) => p.state)).toEqual(['list', 'list', 'list']);
  });
  it('groups by section, in the core\'s order with the pages that have none last, and counts the pages', () => {
    const team = all().places[1]!;
    expect(team.sections.map((s) => [s.name, s.rows.length, s.count])).toEqual([['Phones', 3, '3 pages'], ['Returns and refunds', 3, '3 pages'], ['Other pages', 1, '1 page']]);
    expect(team.total).toBe('7 pages');
  });
  it('makes each row a link to the page, with its one line, and an owner only when it is not me', () => {
    const rows = all().places[1]!.sections[1]!.rows;
    expect(rows.map((r) => [r.title, r.href])).toEqual([['Refund letters', '/page/00000000-0000-4000-8000-000000000042'], ['Refund limits', '/page/00000000-0000-4000-8000-000000000041'], ['Return labels', '/page/00000000-0000-4000-8000-000000000043']]);
    expect(rows[1]!.oneLine).toBe('Who signs off on a large refund.');
    expect(rows.map((r) => r.owner)).toEqual(['Ben', '', 'Alex Example']);
  });
  it('shows a few rows of a long section and says how many there are with a link to all of them in that place', () => {
    const v = all('', 'long');
    const s = v.places[1]!.sections.find((x) => x.name === 'Returns and refunds')!;
    expect(s.rows).toHaveLength(5);
    expect(s.seeAll).toEqual({ label: 'See all 14', href: '/explore?place=team&section=Returns+and+refunds' });
    expect(v.places[1]!.sections.find((x) => x.name === 'Phones')!.seeAll).toBeNull();
  });
  it('shows every row of one section in one place, with the way back and the core\'s cursor for the rest', () => {
    const web = 'place=team&section=Huge';
    const v = exploreView([{ key: 'team', pages: read(TEAM, web, 'huge') }], q(web), NAMES);
    expect(v.places).toHaveLength(1);
    expect(v.places[0]!.sections[0]!.rows).toHaveLength(100);
    expect(v.places[0]!.sections[0]!.seeAll).toBeNull();
    expect(v.back).toBe('/explore');
    expect(v.places[0]!.more?.label).toBe('More pages');
    expect(v.places[0]!.more?.href).toMatch(/^\/explore\?place=team&section=Huge&cursor=/);
  });
  it('says a place with no pages has none, and a filter that finds nothing says so with the words', () => {
    expect(all('', 'empty').places.map((p) => p.state)).toEqual(['empty', 'empty', 'empty']);
    const none = all('q=zzzz');
    expect(none.places.map((p) => p.state)).toEqual(['none', 'none', 'none']);
  });
  it('keeps the words in every link it makes, and gives the way out of a filter', () => {
    const v = all('q=refund', 'long');
    expect(v.clear).toBe('/explore');
    for (const p of v.places) for (const s of p.sections) if (s.seeAll) expect(s.seeAll.href).toContain('q=refund');
    expect(all().clear).toBeNull();
  });
  it('leaves a place out when the person has none (no team)', () => {
    const v = exploreView([{ key: 'mine', pages: read('mine') }, { key: 'company', pages: read(COMPANY) }], q(), { team: '', company: 'Example Co' });
    expect(v.places.map((p) => p.key)).toEqual(['mine', 'company']);
  });
  it('shows a title that is empty as Untitled, and a title with markup as plain text', () => {
    const pages = read('mine');
    pages.items[0]!.title = '<img src=x onerror=alert(1)>';
    pages.items[1]!.title = '  ';
    const v = exploreView([{ key: 'mine', pages }], q(), NAMES);
    const titles = v.places[0]!.sections.flatMap((s) => s.rows.map((r) => r.title));
    expect(titles).toContain('<img src=x onerror=alert(1)>');
    expect(titles).toContain('Untitled');
  });
});
