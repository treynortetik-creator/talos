import { describe, expect, it } from 'vitest';
import { checkNote, decideBody } from '#lib/decision.ts'
import { suggestBody, type SuggestValues } from '#lib/suggest.ts'
const ok: SuggestValues = { body: 'New words.', reason: 'Finance changed the limit.', sourceText: 'Finance meeting', sourceDate: '2026-12-07', sourceLink: '', reviewBy: '' };

describe('a change to a shared page needs its reason, its source and the day of it (UI-SPEC rule 4)', () => {
  it("is the body of POST /api/proposals: the version it started from, only the words, the reason and the source; approve_now only when asked", () => {
    // a change that began as an older version of the page says so (History); one that did not never has the key
    expect(suggestBody(ok, 'p-1', 4, false, 2)).toMatchObject({ brought_back_from: 2 });
    expect(suggestBody(ok, 'p-1', 4, true, 2)).toMatchObject({ approve_now: true, brought_back_from: 2 });
    expect(suggestBody(ok, 'p-1', 4, false, null)).not.toHaveProperty('brought_back_from');
    expect(suggestBody({ ...ok, reason: ' Why. ', sourceText: ' S ', sourceDate: ' 2026-12-07 ' }, 'p-1', 4, false)).toEqual({ page_id: 'p-1', base_version: 4, changes: { body: 'New words.' }, reason: 'Why.', source: { text: 'S', date: '2026-12-07' } });
    expect(suggestBody(ok, 'p-1', 4, true)).toMatchObject({ approve_now: true });
    expect(suggestBody(ok, 'p-1', 4, false)).not.toHaveProperty('approve_now');
    // nobody is named: the core asks the page's owner
    expect(suggestBody(ok, 'p-1', 4, false)).not.toHaveProperty('reviewer_id');
  });
});

describe('a decision, an answer, and sending it again', () => {
  it('needs a question and a reason, never a note on an approval', () => {
    expect(checkNote('approve', '')).toBeNull();
    expect(checkNote('ask', '  ')).toBe('required');
    expect(checkNote('reject', '')).toBe('required');
    expect(checkNote('reject', 'No.')).toBeNull();
    expect(checkNote('reject', 'a'.repeat(2001))).toBe('too_long');
    expect(checkNote('approve', 'a'.repeat(2001))).toBe('too_long');
    expect(checkNote('ask', 'a\u0000')).toBe('bad_format');
  });
  it('sends the revision the person read, and the note trimmed (none for an empty one)', () => {
    expect(decideBody('reject', ' No. ', 2)).toEqual({ decision: 'reject', revision: 2, note: 'No.' });
    expect(decideBody('approve', '', 1)).toEqual({ decision: 'approve', revision: 1 });
  });
});

