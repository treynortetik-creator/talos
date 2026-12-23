import { describe, expect, it } from 'vitest';
import { mergeBoth, putBody, readForm, type EditValues } from '#lib/pageform.ts';

const base: EditValues = { title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceLink: 'https://example.test/s', sourceDate: '2026-12-07', reviewBy: '2027-01-04' };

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
  it('clears the review date (null) when the field was emptied and a date was set before', () => {
    expect(putBody({ ...base, reviewBy: '' }, 1, true)).toHaveProperty('review_by', null);
    expect(putBody({ ...base, reviewBy: ' ' }, 1, true)).toHaveProperty('review_by', null);
  });
  it('sends nothing about the review date when it was empty and still is (never an empty string: that is a 422)', () => {
    expect(putBody({ ...base, reviewBy: '' }, 1, false)).not.toHaveProperty('review_by');
  });
});

describe('reading the form a browser posts', () => {
  it('a missing field is empty text; a version that is not a whole number is null; a started time that is not one is null', () => {
    const fd = new FormData();
    fd.set('base_version', 'x');
    fd.set('started_at', 'later');
    expect(readForm(fd)).toEqual({ values: { title: '', oneLine: '', body: '', sourceText: '', sourceLink: '', sourceDate: '', reviewBy: '' }, baseVersion: null, currentVersion: null, hadReview: false, startedAt: null });
  });
});

describe('"Put both in the page"', () => {
  it('puts the saved passage and then the person\'s own, both whole, in the page; the single-line fields stay as the person wrote them', () => {
    const saved = { ...base, body: 'Saved text.', title: 'Their title' };
    const mine = { ...base, body: 'My text.', title: 'My title' };
    expect(mergeBoth(mine, saved)).toEqual({ ...mine, body: 'Saved text.\n\nMy text.' });
  });
});
