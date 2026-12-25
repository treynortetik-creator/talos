import { describe, expect, it } from 'vitest';
import { mergeBoth, putBody, type EditValues } from '#lib/pageform.ts'

const base: EditValues = { title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceLink: 'https://example.test/s', sourceDate: '2026-12-07', reviewBy: '2027-01-04' };

describe('what is sent to PUT /api/pages/:id', () => {
  it('trims the one-line fields, never the page', () => {
    expect(putBody({ ...base, title: '  T  ', oneLine: ' O ', body: ' B\n' }, 1, true)).toMatchObject({ title: 'T', one_line: 'O', body: ' B\n' });
  });
  it('clears the review date (null) when the field was emptied and a date was set before', () => {
    expect(putBody({ ...base, reviewBy: '' }, 1, true)).toHaveProperty('review_by', null);
    expect(putBody({ ...base, reviewBy: ' ' }, 1, true)).toHaveProperty('review_by', null);
  });
});

describe('"Put both in the page"', () => {
  it('puts the saved passage and then the person\'s own, both whole, in the page; the single-line fields stay as the person wrote them', () => {
    const saved = { ...base, body: 'Saved text.', title: 'Their title' };
    const mine = { ...base, body: 'My text.', title: 'My title' };
    expect(mergeBoth(mine, saved)).toEqual({ ...mine, body: 'Saved text.\n\nMy text.' });
  });
});
