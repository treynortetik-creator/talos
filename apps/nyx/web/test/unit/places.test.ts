import { describe, expect, it } from 'vitest';
import { SECTION_ROWS, listHref, listView, readListQuery } from '#lib/places.ts';
import { PATHS } from '#lib/server/paths.ts';
import { parsePlace, parsePlacePages } from '#lib/server/validate-places.ts';
import { pagesAnswer, placeAnswer } from '../mock/places.ts';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const info = (shell = 'atlas', lists = 'ok') => parsePlace(clone(placeAnswer('7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', shell, lists).body));
const q = (s = '') => readListQuery(new URLSearchParams(s));
/** The core is asked what the load would ask it for these words, filter and section. */
const pages = (web = '', shell = 'atlas', lists = 'ok') => {
  const w = q(web);
  const asked = new URL(PATHS.placePages('x', { q: w.q, owner: w.filter === 'yours', due: w.filter === 'due', section: w.section, cursor: w.cursor, limit: 100 }), 'http://x').searchParams;
  return parsePlacePages(clone(pagesAnswer('7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', asked, shell, lists).body));
};
const view = (qs = '', shell = 'atlas', lists = 'ok') => listView('team', info(shell, lists), pages(qs, shell, lists), q(qs));
const reviews = (v: ReturnType<typeof view>) => v.sections.flatMap((s) => s.rows.map((r) => [r.title, r.review?.text, r.review?.tone]));

describe('the list\'s address', () => {
  it('has no parameters for the plain list, and keeps only the ones in force, in one order', () => {
    expect(listHref('team')).toBe('/team');
    expect(listHref('company', { q: 'refund', filter: 'due' })).toBe('/company?q=refund&show=due');
    expect(listHref('team', { filter: 'all', section: 'Returns and refunds' })).toBe('/team?section=Returns+and+refunds');
    expect(listHref('team', { q: 'a&b', cursor: 'abc_-' })).toBe('/team?q=a%26b&cursor=abc_-');
    expect(listHref('team', { other: true, filter: 'due' })).toBe('/team?show=due&other=1');
    expect(listHref('team', { section: 'Phones', other: true })).toBe('/team?section=Phones');
  });
  it('is read as trimmed words, a filter, a section and a cursor; anything else is ignored', () => {
    expect(q()).toEqual({ q: '', filter: 'all', section: null, cursor: null, other: false });
    expect(q('q=%20refund%20&show=due&section=Phones&cursor=abc')).toEqual({ q: 'refund', filter: 'due', section: 'Phones', cursor: 'abc', other: false });
    expect(q('show=late&section=&cursor=a%20b')).toEqual({ q: '', filter: 'all', section: null, cursor: null, other: false });
    expect(q('other=1')).toMatchObject({ other: true, section: null });
    expect(q('other=1&section=Phones')).toMatchObject({ other: false, section: 'Phones' });
    expect(q('other=2').other).toBe(false);
    expect(q('show=yours').filter).toBe('yours');
    expect(q(`section=${'x'.repeat(501)}`).section).toBeNull();
  });
  it('cuts words over 200 characters', () => {
    expect([...q(`q=${'a'.repeat(300)}`).q]).toHaveLength(200);
  });
});

describe('the review label of a row: "By [date]", amber "Due in [n] days" from 7 days before, amber "[n] days late"', () => {
  it('is worked out from the core\'s days left, with no clock of ours', () => {
    const v = view();
    expect(reviews(v)).toEqual(expect.arrayContaining([
      ['Old checklist', '7 days late', 'amber'],
      ['Phone greeting', 'Due in 1 day', 'amber'],
      ['Refund letters', 'Due in 7 days', 'amber'],
    ]));
    const by = reviews(v).filter((r) => r[2] === 'plain').map((r) => r[1]);
    expect(by.length).toBe(4);
    for (const text of by) expect(text).toMatch(/^By [A-Z][a-z]{2} \d{1,2}, 2027$/); // next year: the year is said, and a date stays on one line
  });
  it('a page with no review date has no label', () => {
    const p = pages();
    p.items[0]!.review = null;
    const v = listView('team', info(), p, q());
    expect(v.sections.flatMap((s) => s.rows).find((r) => r.title === p.items[0]!.title)!.review).toBeNull();
  });
  it('says "Due today" on the day itself', () => {
    const p = pages();
    p.items[0]!.review = { by: '2026-12-08', status: 'due_soon', daysLeft: 0 };
    expect(listView('team', info(), p, q()).sections.flatMap((s) => s.rows).find((r) => r.title === p.items[0]!.title)!.review).toEqual({ text: 'Due today', tone: 'amber' });
  });
});

describe('the list as a whole', () => {
  it('has the header sentence of the board, the counts on the three filters as links, and sections by name with "Other pages" last', () => {
    const v = view();
    expect(v.header).toBe('Atlas, 7 pages. Everyone on the team can read them. Owners and curators decide on changes.');
    expect(v.filters.map((f) => [f.label, f.href, f.on])).toEqual([['All, 7', '/team', true], ['Review due, 3', '/team?show=due', false], ['Yours, 3', '/team?show=yours', false]]);
    expect(v.sections.map((s) => s.name)).toEqual(['Phones', 'Returns and refunds', 'Other pages']);
    expect(v.state).toBe('list');
    expect(v.button).toEqual({ label: 'Add a page', href: '/team/new' });
  });
  it('the company has its own sentence and button', () => {
    const c = listView('company', parsePlace(clone(placeAnswer('00000000-0000-0000-0000-00000000c0c0', 'atlasmember', 'ok').body)), parsePlacePages(clone(pagesAnswer('00000000-0000-0000-0000-00000000c0c0', new URLSearchParams(), 'atlasmember', 'ok').body)), q());
    expect(c.header).toBe('Example Co, 3 pages. Everyone here can read them. Page owners decide on changes.');
    expect(c.button).toEqual({ label: 'Suggest a new page', href: '/company/new' });
    expect(c.searchLabel).toBe('Search in Company');
  });
  it('a member suggests; a person who may do neither has no button', () => {
    expect(view('', 'atlasmember').button?.label).toBe('Suggest a new page');
    const i = info();
    i.can = { addPage: false, suggestPage: false };
    expect(listView('team', i, pages(), q()).button).toBeNull();
    expect(listView('team', i, pages(), q()).emptyButton).toBeNull();
  });
  it('the filter in force is the one marked; the words are kept on the others; a section is none of them', () => {
    const v = view('show=due');
    expect(v.filters.map((f) => f.on)).toEqual([false, true, false]);
    expect(view('q=refund&show=yours').filters.map((f) => f.href)).toEqual(['/team?q=refund', '/team?q=refund&show=due', '/team?q=refund&show=yours']);
    expect(view('section=Phones').filters.map((f) => f.on)).toEqual([false, false, false]);
  });
  it('searching: "[n] pages with "[words]" in My team"; found says one page in the singular', () => {
    expect(view('q=refund').found).toBe('2 pages with "refund" in My team');
    expect(view('q=weekend').found).toBe('1 page with "weekend" in My team');
    expect(view().found).toBeNull();
  });
  it('searching for nothing: the none state, with both ways out', () => {
    const v = view('q=parking&show=due');
    expect(v.state).toBe('none');
    expect(v.found).toBeNull();
    expect(v.noneLook).toBe('/search?q=parking');
    expect(v.noneClear).toBe('/team?show=due');
  });
  it('a place with no pages is empty (and says it in the short header); with words and none found it is not', () => {
    const v = view('', 'atlas', 'empty');
    expect(v.state).toBe('empty');
    expect(v.header).toBe('Atlas. Everyone on the team can read these pages.');
    expect(v.emptyButton).toEqual({ label: 'Add the first page', href: '/team/new' });
    expect(view('', 'atlasmember', 'empty').emptyButton?.label).toBe('Suggest the first page');
    expect(view('q=x', 'atlas', 'empty').state).toBe('none');
  });
  it('a filter that leaves nothing says so, without the none state', () => {
    const p = pages('show=yours', 'atlasmember');
    p.items = [];
    p.sections = [];
    p.total = 0;
    const v = listView('team', info('atlasmember'), p, q('show=yours'));
    expect(v.state).toBe('list');
    expect(v.filterNone).toBe(true);
  });
});

describe('long sections', () => {
  it(`show ${SECTION_ROWS} rows and [See all [n]], which asks for that section; short ones show everything and have no button`, () => {
    const v = view('', 'atlas', 'long');
    const returns = v.sections.find((s) => s.name === 'Returns and refunds')!;
    expect(returns.rows).toHaveLength(SECTION_ROWS);
    expect(returns.seeAll).toEqual({ href: '/team?section=Returns+and+refunds', label: 'See all 14' });
    const phones = v.sections.find((s) => s.name === 'Phones')!;
    expect(phones.rows).toHaveLength(2);
    expect(phones.seeAll).toBeNull();
  });
  it('one section whole: every row, no See all, the way back to all sections, and the other filters left off', () => {
    const v = view('section=Returns+and+refunds', 'atlas', 'long');
    expect(v.sections).toHaveLength(1);
    expect(v.sections[0]!.rows).toHaveLength(14);
    expect(v.sections[0]!.seeAll).toBeNull();
    expect(v.allSections).toBe('/team');
    expect(view('q=refund&section=Returns+and+refunds', 'atlas', 'long').allSections).toBe('/team?q=refund');
  });
  it('pages with no section are cut like the others, and their See all asks for the pages that have none', () => {
    const p = pages();
    p.items = p.items.map((r, n) => ({ ...r, section: null, id: `00000000-0000-4000-8000-${String(n + 900).padStart(12, '0')}` }));
    p.sections = [{ name: null, total: p.items.length }];
    const v = listView('team', info(), p, q());
    expect(v.sections[0]!.name).toBe('Other pages');
    expect(v.sections[0]!.rows).toHaveLength(SECTION_ROWS);
    expect(v.sections[0]!.seeAll).toEqual({ href: '/team?other=1', label: 'See all 7' });
    expect(listView('team', info(), p, q('q=x&show=due')).sections[0]!.seeAll?.href).toBe('/team?q=x&show=due&other=1');
  });
  it('the pages with no section, whole: every row, no See all, the way back, and no other section', () => {
    const p = pages();
    p.sections = [{ name: null, total: 1 }, { name: 'Phones', total: 3 }];
    const v = listView('team', info(), p, q('other=1'));
    expect(v.sections.map((s) => s.name)).toEqual(['Other pages']);
    expect(v.sections[0]!.seeAll).toBeNull();
    expect(v.allSections).toBe('/team');
    expect(v.filters.map((f) => f.on)).toEqual([false, false, false]);
  });
  it('a section with no rows is never drawn, however many pages it says it has', () => {
    const p = pages('', 'atlas', 'long');
    p.items = p.items.filter((r) => r.section !== 'Returns and refunds');
    const v = listView('team', info('atlas', 'long'), p, q());
    expect(v.sections.map((s) => s.name)).toEqual(['Phones']);
  });
  it('says so when the list was longer than could be read', () => {
    const p = pages();
    expect(listView('team', info(), p, q()).capped).toBe(false);
    expect(listView('team', info(), { ...p, capped: true }, q()).capped).toBe(true);
  });
  it('more rows of a section are a link with the core\'s cursor', () => {
    const p = pages('section=Returns+and+refunds', 'atlas', 'long');
    p.nextCursor = 'abc_-';
    expect(listView('team', info('atlas', 'long'), p, q('section=Returns+and+refunds')).more).toEqual({ href: '/team?section=Returns+and+refunds&cursor=abc_-', label: 'More pages' });
    expect(listView('team', info('atlas', 'long'), p, q()).more).toBeNull();
  });
});

describe('rows', () => {
  it('say You for my own pages, give the owner\'s name otherwise, and link only a real page id', () => {
    const v = view();
    const rows = v.sections.flatMap((s) => s.rows);
    expect(rows.find((r) => r.title === 'Refund limits')).toMatchObject({ owner: 'You', href: '/page/00000000-0000-4000-8000-000000000041', checked: 'Nov 20, 2026' });
    expect(rows.find((r) => r.title === 'Weekend cover')!.owner).toBe('Ben');
    const p = pages();
    p.items[0]!.id = '../settings';
    expect(listView('team', info(), p, q()).sections.flatMap((s) => s.rows).find((r) => r.href === null)).toBeTruthy();
  });
  it('an untitled page is called Untitled', () => {
    const p = pages();
    p.items[0]!.title = '  ';
    expect(listView('team', info(), p, q()).sections.flatMap((s) => s.rows).map((r) => r.title)).toContain('Untitled');
  });
});

describe('what the core sends is checked', () => {
  it.each([
    ['counts that are not numbers', (b: Record<string, any>) => (b.counts = 'many')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['a place that is mine', (b: Record<string, any>) => (b.place.kind = 'mine')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['no can', (b: Record<string, any>) => delete b.can], // eslint-disable-line @typescript-eslint/no-explicit-any
  ])('a place with %s is a wrong shape', (_n, f) => {
    const b = clone(placeAnswer('7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', 'atlas', 'ok').body) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    f(b);
    expect(() => parsePlace(b)).toThrow(/^shape: /);
  });
  it.each([
    ['items that are not a list', (b: Record<string, any>) => (b.items = 'none')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['a checked date that is not a day', (b: Record<string, any>) => (b.items[0].checked_date = 'yesterday')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['a section total that is negative', (b: Record<string, any>) => (b.sections[0].total = -1)], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['a cursor that is empty', (b: Record<string, any>) => (b.next_cursor = '')], // eslint-disable-line @typescript-eslint/no-explicit-any
  ])('pages with %s are a wrong shape', (_n, f) => {
    const b = clone(pagesAnswer('7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', new URLSearchParams(), 'atlas', 'ok').body) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    f(b);
    expect(() => parsePlacePages(b)).toThrow(/^shape: /);
  });
  it('the core\'s own extra fields are not passed on', () => {
    const b = clone(pagesAnswer('7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', new URLSearchParams(), 'atlas', 'ok').body) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    b.items[0].secret = 'x';
    expect(JSON.stringify(parsePlacePages(b))).not.toContain('secret');
  });
});
