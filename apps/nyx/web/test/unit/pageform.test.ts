import { describe, expect, it } from 'vitest';
import { changedFields, mergeBoth, putBody, readForm, valuesOf, whatChanged, type EditValues } from '#lib/pageform.ts';
import { parsePage } from '#lib/server/validate.ts';
import { PAGES, P } from '../mock/fixtures.ts';

const page = (n: number) => parsePage(JSON.parse(JSON.stringify(PAGES[P(n)])));
const base: EditValues = { title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceLink: 'https://example.test/s', sourceDate: '2026-12-07', reviewBy: '2027-01-04' };

describe('the editor starts from the page', () => {
  it('has each field as text, and a page with no source or review as empty fields', () => {
    expect(valuesOf(page(1))).toEqual({ title: 'Phone cover over the break', oneLine: expect.stringContaining('Who answers'), body: expect.stringContaining('Phones stay open'), sourceText: 'Chat with Lucinda Varga', sourceLink: 'https://chat.example.test/c/9', sourceDate: '2026-12-07', reviewBy: '2027-01-04' });
    expect(valuesOf(page(6))).toMatchObject({ sourceText: '', sourceLink: '', sourceDate: '', reviewBy: '' });
    // a source with a name and no date: the date field starts empty, and putting the page back as it is sends the date as null
    expect(valuesOf(page(20))).toMatchObject({ sourceText: 'Chat with the dispatch group', sourceLink: '', sourceDate: '', reviewBy: '2027-01-04' });
    expect(valuesOf(page(21))).toMatchObject({ sourceText: 'Dispatch group notes', sourceLink: 'https://chat.example.test/c/21', sourceDate: '' });
  });
});

describe('what changed (the words of the discard question)', () => {
  it('lists the changed fields in the order of the form, and says nothing when nothing changed', () => {
    expect(changedFields(base, base)).toEqual([]);
    expect(changedFields(base, { ...base, body: 'B2', title: 'T2' })).toEqual(['title', 'body']);
    expect(changedFields(base, { ...base, sourceText: 'x' })).toEqual(['source']);
    expect(changedFields(base, { ...base, sourceLink: 'https://example.test/other' })).toEqual(['source']);
    expect(changedFields(base, { ...base, sourceDate: '2026-12-01', reviewBy: '2027-02-01' })).toEqual(['sourceDate', 'reviewBy']);
  });
  it('words them: one, two, or several', () => {
    expect(whatChanged(['body'])).toBe('changes to the page');
    expect(whatChanged(['title', 'body'])).toBe('changes to the title and the page');
    expect(whatChanged(['title', 'oneLine', 'body', 'reviewBy'])).toBe('changes to the title, the one line, the page and the review date');
    expect(whatChanged([])).toBe('');
  });
});

describe('what is sent to PUT /api/pages/:id', () => {
  it('sends the version it started from and every field of the form', () => {
    expect(putBody(base, 3, true)).toEqual({ base_version: 3, title: 'T', one_line: 'O', body: 'B', source: { text: 'S', link: 'https://example.test/s', date: '2026-12-07' }, review_by: '2027-01-04' });
  });
  it('trims the one-line fields, never the page', () => {
    expect(putBody({ ...base, title: '  T  ', oneLine: ' O ', body: ' B\n' }, 1, true)).toMatchObject({ title: 'T', one_line: 'O', body: ' B\n' });
  });
  it('clears the source when its name and date are both empty, and sends none of it as empty text', () => {
    const b = putBody({ ...base, sourceText: ' ', sourceLink: '', sourceDate: '' }, 1, true);
    expect(b.source).toBeNull();
  });
  it('a source with a name and no link or date sends null for them, and the core says what it needs', () => {
    expect(putBody({ ...base, sourceLink: '', sourceDate: '' }, 1, true).source).toEqual({ text: 'S', link: null, date: null });
  });
  it('clears the review date (null) when the field was emptied and a date was set before', () => {
    expect(putBody({ ...base, reviewBy: '' }, 1, true)).toHaveProperty('review_by', null);
    expect(putBody({ ...base, reviewBy: ' ' }, 1, true)).toHaveProperty('review_by', null);
  });
  it('sends nothing about the review date when it was empty and still is (never an empty string: that is a 422)', () => {
    expect(putBody({ ...base, reviewBy: '' }, 1, false)).not.toHaveProperty('review_by');
  });
  it('has no field the contract does not know', () => {
    expect(Object.keys(putBody(base, 1, true)).sort()).toEqual(['base_version', 'body', 'one_line', 'review_by', 'source', 'title']);
  });
});

describe('reading the form a browser posts', () => {
  it('reads the seven fields and the version, as text, and ignores any other field', () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ title: 'T', one_line: 'O', body: 'B', source_text: 'S', source_link: 'L', source_date: '2026-12-07', review_by: '2027-01-04', had_review: '1', base_version: '4', current_version: '6', extra: 'x', started_at: '2026-12-08T01:00:00Z' })) fd.set(k, v);
    expect(readForm(fd)).toEqual({ values: { title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceLink: 'L', sourceDate: '2026-12-07', reviewBy: '2027-01-04' }, baseVersion: 4, currentVersion: 6, hadReview: true, startedAt: '2026-12-08T01:00:00Z' });
  });
  it('a missing field is empty text; a version that is not a whole number is null; a started time that is not one is null', () => {
    const fd = new FormData();
    fd.set('base_version', 'x');
    fd.set('started_at', 'later');
    expect(readForm(fd)).toEqual({ values: { title: '', oneLine: '', body: '', sourceText: '', sourceLink: '', sourceDate: '', reviewBy: '' }, baseVersion: null, currentVersion: null, hadReview: false, startedAt: null });
  });
  it('a file in a field is not text', () => {
    const fd = new FormData();
    fd.set('title', new File(['x'], 'x.txt'));
    expect(readForm(fd).values.title).toBe('');
  });
});

describe('"Put both in the page"', () => {
  it('puts the saved passage and then the person\'s own, both whole, in the page; the single-line fields stay as the person wrote them', () => {
    const saved = { ...base, body: 'Saved text.', title: 'Their title' };
    const mine = { ...base, body: 'My text.', title: 'My title' };
    expect(mergeBoth(mine, saved)).toEqual({ ...mine, body: 'Saved text.\n\nMy text.' });
  });
  it('the same passage is not put in twice', () => {
    expect(mergeBoth({ ...base, body: 'Same.' }, { ...base, body: 'Same.' }).body).toBe('Same.');
  });
  it('an empty side is left out', () => {
    expect(mergeBoth({ ...base, body: '' }, { ...base, body: 'Saved.' }).body).toBe('Saved.');
    expect(mergeBoth({ ...base, body: 'Mine.' }, { ...base, body: '  \n' }).body).toBe('Mine.');
  });
});
