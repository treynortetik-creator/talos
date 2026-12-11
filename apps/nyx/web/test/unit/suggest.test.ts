import { describe, expect, it } from 'vitest';
import { answerBody, checkAnswer, checkNote, decideBody, isDecision, readAnswer, readNote, resubmitBody } from '#lib/decision.ts';
import { SUGGEST_MAX, checkSuggest, emptySuggest, readSuggestForm, readVersion, suggestBody, unix, type SuggestValues } from '#lib/suggest.ts';

const form = (o: Record<string, string>) => new Map(Object.entries(o)) as unknown as FormData;
const ok: SuggestValues = { body: 'New words.', reason: 'Finance changed the limit.', sourceText: 'Finance meeting', sourceDate: '2026-12-07', sourceLink: '', reviewBy: '' };

describe("a suggestion's form", () => {
  it('is read from what a browser posts; new lines are one character, a missing field is empty text', () => {
    expect(readSuggestForm(form({ body: 'a\r\nb\rc', reason: 'R\r\nS', source_text: 'S', source_date: '2026-12-07', source_link: 'https://example.com/a', review_by: '2027-05-01' }))).toEqual({ body: 'a\nb\nc', reason: 'R\nS', sourceText: 'S', sourceDate: '2026-12-07', sourceLink: 'https://example.com/a', reviewBy: '2027-05-01' });
    expect(readSuggestForm({ get: () => new Blob(['x']) } as unknown as FormData)).toEqual(emptySuggest());
    expect(unix('a\r\nb')).toBe('a\nb');
  });
  it('names the version it was made against, as a whole number of up to nine digits; a missing one is never 0', () => {
    expect(readVersion(form({ base_version: '4' }))).toBe(4);
    for (const v of ['0', '', 'x', '-1', '1.5', '1234567890', ' 4']) expect(readVersion(form({ base_version: v })), v).toBeNull();
    expect(readVersion(form({}))).toBeNull();
  });
});

describe('a change to a shared page needs its reason, its source and the day of it (UI-SPEC rule 4)', () => {
  it('whole words are fine', () => expect(checkSuggest(ok, 'Old words.')).toEqual({ errors: {}, missing: 0 }));
  it('words that are the page\'s own change nothing', () => expect(checkSuggest(ok, 'New words.').errors).toEqual({ changes: 'required' }));
  it('neither a source nor its day: two things are missing; one: one', () => {
    expect(checkSuggest({ ...ok, sourceText: ' ', sourceDate: '' }, 'x')).toEqual({ errors: { sourceText: 'required', sourceDate: 'required' }, missing: 2 });
    expect(checkSuggest({ ...ok, sourceText: '' }, 'x')).toEqual({ errors: { sourceText: 'required' }, missing: 1 });
    expect(checkSuggest({ ...ok, sourceDate: '' }, 'x')).toEqual({ errors: { sourceDate: 'required' }, missing: 1 });
  });
  it('a day that is not a day is that field\'s error, not "missing"', () => {
    for (const d of ['2026-02-31', 'tomorrow', '2026-1-1']) expect(checkSuggest({ ...ok, sourceDate: d }, 'x'), d).toEqual({ errors: { sourceDate: 'bad_format' }, missing: 0 });
  });
  it('the reason and the words are needed, and limited as the core limits them', () => {
    expect(checkSuggest({ ...ok, reason: '  ' }, 'x').errors).toEqual({ reason: 'required' });
    expect(checkSuggest({ ...ok, body: ' ' }, 'x').errors).toEqual({ body: 'required' });
    expect(checkSuggest({ ...ok, reason: 'a'.repeat(SUGGEST_MAX.reason + 1) }, 'x').errors.reason).toBe('too_long');
    expect(checkSuggest({ ...ok, body: 'a'.repeat(SUGGEST_MAX.body + 1) }, 'x').errors.body).toBe('too_long');
    expect(checkSuggest({ ...ok, sourceText: 'a'.repeat(SUGGEST_MAX.sourceText + 1) }, 'x').errors.sourceText).toBe('too_long');
    expect(checkSuggest({ ...ok, sourceText: 'two\nlines' }, 'x').errors.sourceText).toBe('bad_format');
    expect(checkSuggest({ ...ok, reason: 'a\u0000b' }, 'x').errors.reason).toBe('bad_format');
  });
  it('the optional link and review day are checked as the core checks them, and sent only when there are some', () => {
    expect(checkSuggest({ ...ok, sourceLink: 'http://example.com', reviewBy: '3000-01-01' }, 'x').errors).toEqual({ sourceLink: 'bad_format', reviewBy: 'bad_format' });
    expect(checkSuggest({ ...ok, sourceLink: 'https://example.com/n', reviewBy: '2027-05-19' }, 'x').errors).toEqual({});
    expect(checkSuggest({ ...ok, sourceLink: `https://example.com/${'a'.repeat(2000)}` }, 'x').errors.sourceLink).toBe('too_long');
    expect(suggestBody(ok, 'p-1', 4, false)).not.toHaveProperty('review_by');
    expect(suggestBody(ok, 'p-1', 4, false).source).not.toHaveProperty('link'); // (the page's own link stays)
    const b = suggestBody({ ...ok, sourceLink: 'https://example.com/n', reviewBy: '2027-05-19' }, 'p-1', 4, false);
    expect(b).toMatchObject({ review_by: '2027-05-19', source: { link: 'https://example.com/n' } });
  });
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
  it('knows the three decisions', () => {
    expect(['approve', 'ask', 'reject'].every(isDecision)).toBe(true);
    for (const x of ['', 'Approve', 'delete', null, 1]) expect(isDecision(x)).toBe(false);
  });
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
  it('reads the one box of a decision, with new lines as one character', () => {
    expect(readNote(form({ note: 'a\r\nb' }))).toBe('a\nb');
    expect(readNote(form({}))).toBe('');
    expect(readAnswer(form({ answer: 'x\r\ny', words: 'w' }))).toEqual({ answer: 'x\ny', words: 'w' });
  });
  it('an answer needs words; the words of the page go only when they changed', () => {
    expect(checkAnswer('', 'w')).toBe('required');
    expect(checkAnswer('Before tax.', 'w')).toBeNull();
    expect(checkAnswer('x'.repeat(2001), 'w')).toBe('too_long');
    expect(answerBody(' Before tax. ', 'same', 'same')).toEqual({ answer: 'Before tax.' });
    expect(answerBody('Before tax.', 'new', 'old')).toEqual({ answer: 'Before tax.', changes: { body: 'new' } });
    expect(answerBody('Before tax.', '  ', 'old')).toEqual({ answer: 'Before tax.' });
  });
  it('sending it again carries new words only when there are some', () => {
    expect(resubmitBody('same', 'same')).toEqual({});
    expect(resubmitBody('new', 'old')).toEqual({ changes: { body: 'new' } });
    expect(resubmitBody('', 'old')).toEqual({});
  });
});

import { W } from '#lib/words.ts';
describe('the words of "What happens next" and the hints', () => {
  it('they and their stand where the board has a pronoun; "Any of them" from three people', () => {
    expect(W.suggest.memberOne('Ana', [])).toBe('Ana, who owns the page, sees it on their Mine page today.');
    expect(W.suggest.memberOne('Ana', ['Ben'])).toBe('Ana, who owns the page, sees it on their Mine page today. So does the curator, Ben. Either of them can decide.');
    expect(W.suggest.memberOne('Ana', ['Ben', 'Cleo'])).toBe('Ana, who owns the page, sees it on their Mine page today. So do the curators, Ben and Cleo. Any of them can decide.');
    expect(W.suggest.sendBody()).toBe(' They can approve it, ask you a question, or reject it with a reason. The answer shows up on your Mine page.');
    expect(W.suggestion.answerOf('Ana')).toBe('Their answer');
    expect(W.review.rejectHint('Ben')).toBe('Needed. Ben sees these exact words on their Mine page.');
    expect(W.review.askBody('Ben')).toContain('when they do.');
  });
  it('the source hint leaves the date to the date box', () => {
    expect(W.suggest.fromHint).toBe('A page, a message, a meeting or a file. Whoever decides sees this with your change.');
  });
  it('the board\'s new words', () => {
    expect(W.review.beatenUnknown).toBe('Someone else decided this first.');
    expect(W.review.beatenOwn('Alex', 'rejected', '9:31 AM')).toBe('Alex rejected this at 9:31 AM, while you had it open. Taking it back was not sent.');
    expect(W.review.reread).toBe('I have read it again');
    expect(W.suggest.rebase).toBe('Keep my words on the new version');
    expect(W.review.fieldNames.review_by).toBe('Review by');
  });
});

describe('the day of the source starts as the day it is given', () => {
  it('empty by default, today when asked; the other fields stay empty', () => {
    expect(emptySuggest('Words.').sourceDate).toBe('');
    expect(emptySuggest('Words.', '2026-12-08')).toEqual({ body: 'Words.', reason: '', sourceText: '', sourceDate: '2026-12-08', sourceLink: '', reviewBy: '' });
  });
});
