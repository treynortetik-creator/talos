import { describe, expect, it } from 'vitest';
import { ShapeError } from '#lib/server/validate.ts';
import { parseSearch, searchFieldError } from '#lib/server/validate-search.ts';
import { RAW_SEARCH } from '../mock/search.ts';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const raw = (patch: (j: J) => void = () => {}): J => {
  const j = JSON.parse(JSON.stringify(RAW_SEARCH('returning shelving', null))) as J;
  patch(j);
  return j;
};
const pathOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof ShapeError) return e.path;
    throw e;
  }
  return 'no error';
};

describe('GET /api/search, as a result', () => {
  it('reads the words, the counts, each hit and the cursor', () => {
    const r = parseSearch(raw());
    expect(r).toMatchObject({ q: 'returning shelving', counts: { all: 3, mine: 1, team: 1, company: 1 }, nextCursor: null });
    expect(r.items).toHaveLength(3);
    expect(r.items[1]).toMatchObject({
      title: 'Returns: the window for sending back', place: 'team', placeName: 'Dispatch', owner: { name: 'Dov Pellegrin', me: false }, checked: '2026-09-03',
      review: { status: 'late', daysLeft: -7 }, snippet: { text: expect.any(String), marks: expect.any(Array) },
      disagrees: [{ title: 'Returns policy', place: 'company' }],
    });
  });
  it('an owner, a checked date, a review and a cursor may each be null', () => {
    const r = parseSearch(raw((j) => ((j.items[0].owner = null), (j.items[0].checked_date = null), (j.items[0].review = null), (j.next_cursor = null))));
    expect(r.items[0]).toMatchObject({ owner: null, checked: null, review: null });
  });
  it('marks that are not a pair of whole numbers are dropped; marks that are not a list are a wrong shape', () => {
    const r = parseSearch(raw((j) => (j.items[0].snippet.marks = [[0, 3], [1], 'x', [1.5, 2], ['a', 2], null, [4, 6, 8], [-2, 99]])));
    expect(r.items[0]?.snippet.marks).toEqual([[0, 3], [-2, 99]]);
    expect(pathOf(() => parseSearch(raw((j) => (j.items[0].snippet.marks = 'x'))))).toBe('search.items[0].snippet.marks');
  });
  it('keeps only the fields it knows', () => {
    const r = parseSearch(raw((j) => ((j.secret = 'abc'), (j.items[0].secretNote = 'def'), (j.items[0].one_line = 'ghi'))));
    expect(JSON.stringify(r)).not.toMatch(/abc|def|ghi/);
  });
  it('refuses a shape that is not the contract\'s, naming the field and nothing else', () => {
    expect(pathOf(() => parseSearch(null))).toBe('search');
    expect(pathOf(() => parseSearch(raw((j) => delete j.counts)))).toBe('search.counts');
    expect(pathOf(() => parseSearch(raw((j) => (j.counts.team = -1))))).toBe('search.counts.team');
    expect(pathOf(() => parseSearch(raw((j) => (j.items = {}))))).toBe('search.items');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].id = 5))))).toBe('search.items[1].id');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].place.kind = 'moon'))))).toBe('search.items[1].place.kind');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].checked_date = 'yesterday'))))).toBe('search.items[1].checked_date');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].snippet = null))))).toBe('search.items[1].snippet');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].snippet.text = 5))))).toBe('search.items[1].snippet.text');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].disagrees = null))))).toBe('search.items[1].disagrees');
    expect(pathOf(() => parseSearch(raw((j) => (j.items[1].disagrees[0].page = 'x'))))).toBe('search.items[1].disagrees[0].page');
    expect(pathOf(() => parseSearch(raw((j) => (j.next_cursor = 5))))).toBe('search.next_cursor');
    expect(pathOf(() => parseSearch(raw((j) => (j.next_cursor = 'a'.repeat(3_000)))))).toBe('search.next_cursor');
  });
  it('reads at most 100 hits', () => {
    const r = parseSearch(raw((j) => (j.items = Array.from({ length: 150 }, () => ({ ...j.items[0] })))));
    expect(r.items).toHaveLength(100);
  });
});

describe('the core\'s 422 on a search', () => {
  it('too_long on q is said as too long; anything else on q as a field to check; nothing about q is nothing', () => {
    const body = (code: string, field = 'q') => ({ error: { code: 'validation_failed', message: 'secret', fields: [{ field, code, message: 'secret' }] } });
    expect(searchFieldError(body('too_long'))).toBe('too_long');
    expect(searchFieldError(body('required'))).toBe('other');
    expect(searchFieldError(body('bad_format'))).toBe('other');
    expect(searchFieldError(body('too_long', 'cursor'))).toBe('other');
    expect(searchFieldError(undefined)).toBe('other');
    expect(searchFieldError({ error: { fields: 'x' } })).toBe('other');
  });
});
