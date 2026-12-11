import { describe, expect, it } from 'vitest';
import { QUERY_MAX, canStart, readCursor, readFrom, readPlace, readQuery, searchHref, searchView, startErrorWords } from '#lib/search.ts';
import { parseSearch } from '#lib/server/validate-search.ts';
import { P } from '../mock/fixtures.ts';
import { RAW_SEARCH } from '../mock/search.ts';

describe('the words of the search address', () => {
  it('a query is trimmed; 1 to 200 characters is fine, nothing is none, more is long (counted in whole characters, as the core counts)', () => {
    expect(readQuery(null)).toEqual({ q: '', state: 'none' });
    expect(readQuery('   ')).toEqual({ q: '', state: 'none' });
    expect(readQuery('  returning shelving ')).toEqual({ q: 'returning shelving', state: 'ok' });
    expect(readQuery('a'.repeat(QUERY_MAX)).state).toBe('ok');
    expect(readQuery('a'.repeat(QUERY_MAX + 1)).state).toBe('long');
    expect(readQuery('\u{1F600}'.repeat(QUERY_MAX)).state).toBe('ok'); // 400 units, 200 characters
    expect(readQuery('\u{1F600}'.repeat(QUERY_MAX + 1)).state).toBe('long');
    expect(readQuery(` ${'a'.repeat(QUERY_MAX)} `).state).toBe('ok'); // the spaces do not count
  });
  it('a place that is not mine, team or company is no place (all places)', () => {
    expect(readPlace('mine')).toBe('mine');
    expect(readPlace('team')).toBe('team');
    expect(readPlace('company')).toBe('company');
    for (const v of [null, '', 'all', 'Mine', 'MINE', 'moon', 'mine,team', ' team']) expect(readPlace(v), String(v)).toBeNull();
  });
  it('a cursor is kept only when it looks like the core\'s (url-safe base64, not long)', () => {
    expect(readCursor('eyJoIjoiYSIsIm8iOjI1fQ')).toBe('eyJoIjoiYSIsIm8iOjI1fQ');
    for (const v of [null, '', 'a b', 'a/b', 'a?b=c', '<x>', 'a'.repeat(2_001)]) expect(readCursor(v), String(v)).toBeNull();
  });
  it('an address keeps q, and the place when there is one, and the cursor when there is one', () => {
    expect(searchHref('a b&c', null)).toBe('/search?q=a+b%26c');
    expect(searchHref('x', 'team')).toBe('/search?q=x&place=team');
    expect(searchHref('x', 'mine', 'abc_-')).toBe('/search?q=x&place=mine&cursor=abc_-');
    expect(searchHref('x', null, 'abc', 25)).toBe('/search?q=x&cursor=abc&from=25');
    expect(searchHref('x', null, null, 25)).toBe('/search?q=x'); // (a position means nothing without a cursor)
    expect(searchHref('', null)).toBe('/search');
  });
});

describe('where a page of results starts (only for the words "27-50 of 90")', () => {
  it('is a whole number up to a million, else 0', () => {
    expect(readFrom('25')).toBe(25);
    for (const v of [null, '', '-1', '1.5', 'x', '1e3', '1000001', '25 ']) expect(readFrom(v), String(v)).toBe(0);
  });
});

describe('when a page can be started from the words', () => {
  it('not when they are over 200 UTF-16 units (the core\'s title limit) or have a line break in them', () => {
    expect(canStart('visitor parking')).toBe(true);
    expect(canStart('a'.repeat(200))).toBe(true);
    expect(canStart('a'.repeat(201))).toBe(false);
    expect(canStart('\u{1F600}'.repeat(100))).toBe(true); // 200 units
    expect(canStart('\u{1F600}'.repeat(101))).toBe(false); // 202 units, 101 characters: a search, but not a title
    for (const nl of ['\n', '\r', '\u2028', '\u2029']) expect(canStart(`a${nl}b`), JSON.stringify(nl)).toBe(false);
  });
});

describe('a result, as the screen draws it', () => {
  const view = (q: string, place: 'mine' | 'team' | 'company' | null = null, from = 0) => searchView(parseSearch(JSON.parse(JSON.stringify(RAW_SEARCH(q, place)))), q, place, from);
  it('counts for the filters, the number of pages in view, and each result with its place', () => {
    const v = view('returning shelving');
    expect(v.counts).toEqual({ all: 3, mine: 1, team: 1, company: 1 });
    expect(v.total).toBe(3);
    expect(v.hits.map((h) => [h.placeLabel, h.title])).toEqual([['Company', 'Returns policy'], ['My team', 'Returns: the window for sending back'], ['Mine', 'Order for the school hall']]);
    expect(view('returning shelving', 'team').total).toBe(1);
  });
  it('a title is a link to its page; a bad id is plain text', () => {
    expect(view('returning shelving').hits[0]?.href).toBe(`/page/${P(3)}`);
    const raw = JSON.parse(JSON.stringify(RAW_SEARCH('returning shelving', null)));
    raw.items[0].id = '../../settings';
    expect(searchView(parseSearch(raw), 'x', null).hits[0]?.href).toBeNull();
  });
  it('"Checked [date], owner [person]": you for me, no owner or no date leaves that part out', () => {
    const v = view('returning shelving');
    expect(v.hits[0]?.checked.replace(/ /g, ' ')).toBe('Checked Nov 17, 2026, owner Odette Marsh');
    expect(v.hits[2]?.checked.replace(/ /g, ' ')).toBe('Checked Dec 1, 2026, owner you');
    const raw = JSON.parse(JSON.stringify(RAW_SEARCH('returning shelving', null)));
    raw.items[0].owner = null;
    raw.items[1].checked_date = null;
    const w = searchView(parseSearch(raw), 'x', null);
    expect(w.hits[0]?.checked.replace(/ /g, ' ')).toBe('Checked Nov 17, 2026');
    expect(w.hits[1]?.checked).toBe('Owner Dov Pellegrin');
    raw.items[1].owner = null;
    expect(searchView(parseSearch(raw), 'x', null).hits[1]?.checked).toBe('');
  });
  it('"Disagrees with a page in [place]" once for each place, and "Review [n] days late" when the review is late', () => {
    const v = view('returning shelving');
    expect(v.hits[0]?.chips).toEqual([{ text: 'Disagrees with a page in My team', tone: 'amber' }]);
    expect(v.hits[1]?.chips).toEqual([{ text: 'Disagrees with a page in Company', tone: 'amber' }, { text: 'Review 7 days late', tone: 'amber' }]);
    expect(v.hits[2]?.chips).toEqual([]);
    const raw = JSON.parse(JSON.stringify(RAW_SEARCH('returning shelving', null)));
    raw.items[0].disagrees.push({ ...raw.items[0].disagrees[0], page: { ...raw.items[0].disagrees[0].page, id: P(5) } });
    raw.items[0].review = { by: '2026-12-07', status: 'late', days_left: -1 };
    const w = searchView(parseSearch(raw), 'x', null);
    expect(w.hits[0]?.chips.map((c) => c.text)).toEqual(['Disagrees with a page in My team', 'Review 1 day late']);
  });
  it('a review that is not late says nothing', () => {
    const raw = JSON.parse(JSON.stringify(RAW_SEARCH('returning shelving', null)));
    raw.items[2].review = { by: '2026-12-10', status: 'due_soon', days_left: 2 };
    expect(searchView(parseSearch(raw), 'x', null).hits[2]?.chips).toEqual([]);
  });
  it('the sentence has the marks in bold, and is text only', () => {
    const v = view('returning shelving');
    expect(v.hits[1]?.parts.filter((p) => p.bold).map((p) => p.text)).toEqual(['shelving']);
    const hostile = view('badmarks');
    expect(hostile.hits[0]?.parts.map((p) => p.text).join('')).toBe('<b>x</b> & "q" \u{1F600} end');
    expect(hostile.hits[0]?.parts.some((p) => p.bold)).toBe(true);
  });
  it('the next page is told by the cursor, keeps q, the place and where it starts, and says how many come next', () => {
    const v = view('rota');
    expect(v.more?.href).toMatch(/^\/search\?q=rota&cursor=[A-Za-z0-9_-]+&from=25$/);
    expect(v.more?.label).toBe('Next 25 pages');
    expect(view('rota', 'mine').more?.href).toMatch(/^\/search\?q=rota&place=mine&cursor=[A-Za-z0-9_-]+&from=25$/);
    expect(view('returning shelving').more).toBeNull();
  });
  it('the last next is only what is left: min(25, remaining), and one page is "1 page"', () => {
    const raw = (n: number) => {
      const j = JSON.parse(JSON.stringify(RAW_SEARCH('rota', null)));
      j.counts.all = n;
      return parseSearch(j);
    };
    expect(searchView(raw(90), 'rota', null, 25).more?.label).toBe('Next 25 pages'); // 50 shown, 40 left
    expect(searchView(raw(60), 'rota', null, 25).more?.label).toBe('Next 10 pages'); // 50 shown, 10 left
    expect(searchView(raw(51), 'rota', null, 25).more?.label).toBe('Next 1 page');
    expect(searchView(raw(10), 'rota', null, 25).more?.label).toBe('Next 1 page'); // never 0 or less
  });
  it('a later page says which it shows: "26\u201350 of 90"; the first says nothing; the end never passes the total', () => {
    expect(view('rota').range).toBeNull();
    expect(view('rota', null, 25).range).toBe('26\u201350 of 90');
    expect(view('rota', null, 80).range).toBe('81\u201390 of 90');
    expect(view('returning shelving', null, 0).range).toBeNull();
  });
  it('none: the words, with the place when there is a filter', () => {
    const v = view('visitor parking passes', 'team');
    expect(v.hits).toEqual([]);
    expect(v.total).toBe(0);
  });
});

describe('what a refused "Start a page in Mine" says', () => {
  it('words the first field the core named, in the editor\'s words, and nothing the core said', () => {
    expect(startErrorWords({ title: 'too_long' })).toBe('Use at most 200 characters.');
    expect(startErrorWords({ oneLine: 'required' })).toBe('Add a line about the page.');
    expect(startErrorWords({ body: 'bad_format' })).toBe('Check the page.');
    expect(startErrorWords({ other: 'bad_format' })).toBe('Check the fields and try again.');
    expect(startErrorWords({})).toBe('Check the fields and try again.');
  });
});
