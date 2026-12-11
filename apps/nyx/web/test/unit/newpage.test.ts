import { describe, expect, it } from 'vitest';
import { NEW_MAX, checkNew, emptyNew, missingNote, newErrorWords, proposalBody, readNewForm, type NewValues } from '#lib/newpage.ts';
import { createProposal, newFieldErrors } from '#lib/server/proposalwrite.ts';
import { CoreError } from '#lib/server/core.ts';
import { parseProposalMade } from '#lib/server/validate-places.ts';
import { proposalAnswer } from '../mock/places.ts';

const ok: NewValues = { title: 'Snow days', oneLine: 'What to say when a truck cannot get through.', body: 'Call back by noon.', sourceText: 'Depot meeting', sourceDate: '2026-12-07', section: '', sourceLink: '', reviewBy: '' };
const TEAM = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const form = (o: Record<string, string>) => new Map(Object.entries(o)) as unknown as FormData;

describe('the new page\'s form', () => {
  it('is read from what a browser posts; a missing field, or a file, is empty text', () => {
    expect(readNewForm(form({ title: 'T', one_line: 'O', body: 'B', source_text: 'S', source_date: '2026-12-07', section: 'X', source_link: 'https://example.com/a', review_by: '2027-05-01' }))).toEqual({ title: 'T', oneLine: 'O', body: 'B', sourceText: 'S', sourceDate: '2026-12-07', section: 'X', sourceLink: 'https://example.com/a', reviewBy: '2027-05-01' });
    expect(readNewForm({ get: () => new Blob(['x']) } as unknown as FormData)).toEqual(emptyNew());
  });
});

describe('the optional link and review day (the core checks them, so they are checked here)', () => {
  it('blank is fine; a good link and a real day are fine', () => {
    expect(checkNew({ ...ok, sourceLink: '', reviewBy: '' }).errors).toEqual({});
    expect(checkNew({ ...ok, sourceLink: 'https://example.com/notes/42?a=1#b', reviewBy: '2027-05-19' }).errors).toEqual({});
  });
  it('a link must be lowercase https with a host, no user name, no spaces, no backslash, at most 2,000', () => {
    for (const l of ['http://example.com', 'HTTPS://example.com', 'https://', 'https://user@example.com', 'https://exa mple.com', 'https://example.com/a b', 'https://example.com\\x', 'javascript:alert(1)', 'example.com', 'https://example.com/\u202e', `https://example.com/${'a'.repeat(2000)}`]) {
      expect(checkNew({ ...ok, sourceLink: l }).errors.sourceLink, l).toBeDefined();
    }
  });
  it('a review day must be a real day from 2000 to 2999', () => {
    for (const d of ['1999-12-31', '3000-01-01', '2027-02-31', 'soon', '2027-5-1']) expect(checkNew({ ...ok, reviewBy: d }).errors.reviewBy, d).toBe('bad_format');
    for (const d of ['2000-01-01', '2999-12-31']) expect(checkNew({ ...ok, reviewBy: d }).errors.reviewBy, d).toBeUndefined();
  });
  it('they go to the core only when there are some', () => {
    expect(proposalBody(ok, 'team', TEAM, 'suggest')).not.toHaveProperty('review_by');
    expect(proposalBody(ok, 'team', TEAM, 'suggest').source).toEqual({ text: 'Depot meeting', date: '2026-12-07' });
    const b = proposalBody({ ...ok, sourceLink: ' https://example.com/n ', reviewBy: ' 2027-05-19 ' }, 'team', TEAM, 'publish');
    expect(b.source).toEqual({ text: 'Depot meeting', link: 'https://example.com/n', date: '2026-12-07' });
    expect(b.review_by).toBe('2027-05-19');
  });
});

describe('a shared page needs a source and its date (UI-SPEC rule 4)', () => {
  it('whole words are fine', () => {
    expect(checkNew(ok)).toEqual({ errors: {}, missing: 0 });
  });
  it('neither a source nor its date: two things are missing', () => {
    expect(checkNew({ ...ok, sourceText: '', sourceDate: '' })).toEqual({ errors: { sourceText: 'required', sourceDate: 'required' }, missing: 2 });
    expect(checkNew({ ...ok, sourceText: '   ', sourceDate: ' ' }).missing).toBe(2);
  });
  it('one of them: one thing is missing', () => {
    expect(checkNew({ ...ok, sourceText: '' })).toEqual({ errors: { sourceText: 'required' }, missing: 1 });
    expect(checkNew({ ...ok, sourceDate: '' })).toEqual({ errors: { sourceDate: 'required' }, missing: 1 });
  });
  it('a date that is not a day is that field\'s error, not "missing"', () => {
    for (const d of ['2026-02-31', 'tomorrow', '2026-1-1', '12/07/2026']) expect(checkNew({ ...ok, sourceDate: d }), d).toEqual({ errors: { sourceDate: 'bad_format' }, missing: 0 });
  });
  it('the other fields are needed too, and say so on their own (the missing count is only about the source)', () => {
    expect(checkNew({ ...ok, title: ' ', oneLine: '', body: '' })).toEqual({ errors: { title: 'required', oneLine: 'required', body: 'required' }, missing: 0 });
  });
  it('limits and one-line fields are checked as the core checks them', () => {
    expect(checkNew({ ...ok, title: 'a'.repeat(NEW_MAX.title + 1) }).errors.title).toBe('too_long');
    expect(checkNew({ ...ok, title: 'a'.repeat(NEW_MAX.title) }).errors).toEqual({});
    expect(checkNew({ ...ok, oneLine: 'two\nlines' }).errors.oneLine).toBe('bad_format');
    expect(checkNew({ ...ok, sourceText: 'a'.repeat(501) }).errors.sourceText).toBe('too_long');
    expect(checkNew({ ...ok, section: 'a'.repeat(101) }).errors.section).toBe('too_long');
    expect(checkNew({ ...ok, section: 'Phones' }).errors).toEqual({});
    expect(checkNew({ ...ok, body: 'x'.repeat(200_001) }).errors.body).toBe('too_long');
    expect(checkNew({ ...ok, body: 'a\u0000b' }).errors.body).toBe('bad_format');
  });
});

describe('the note above the form', () => {
  it('says how many things are missing, for the kind of page', () => {
    expect(missingNote('team', 2)).toEqual({ title: 'Two things are missing', body: 'A team page needs a source and its date before it can be sent.' });
    expect(missingNote('team', 1)?.title).toBe('One thing is missing');
    expect(missingNote('company', 1)?.body).toBe('A company page needs a source and its date before it can be sent.');
    expect(missingNote('team', 0)).toBeNull();
  });
  it('each field says what to do, in the editor\'s words', () => {
    expect(newErrorWords('sourceText', 'required')).toBe('Add where this comes from.');
    expect(newErrorWords('sourceDate', 'required')).toBe('Add the date of the source.');
    expect(newErrorWords('sourceDate', 'bad_format')).toBe('Check the source date.');
    expect(newErrorWords('title', 'too_long')).toBe('Use at most 200 characters.');
    expect(newErrorWords('section', 'too_long')).toBe('Use at most 100 characters.');
    expect(newErrorWords('title', undefined)).toBe('');
  });
});

describe('what POST /api/proposals is sent for a new page (docs/API.md 11.9)', () => {
  it('a curator publishing: the team, the words, a reason and approve_now', () => {
    expect(proposalBody(ok, 'team', TEAM, 'publish')).toEqual({
      new_page: { place: 'team', team_id: TEAM },
      changes: { title: 'Snow days', one_line: 'What to say when a truck cannot get through.', body: 'Call back by noon.' },
      reason: 'What to say when a truck cannot get through.',
      source: { text: 'Depot meeting', date: '2026-12-07' },
      approve_now: true,
    });
  });
  it('asking another curator, and suggesting, are the same call without approve_now and without naming anyone', () => {
    for (const mode of ['ask', 'suggest'] as const) {
      const b = proposalBody(ok, 'team', TEAM, mode);
      expect(b).not.toHaveProperty('approve_now');
      expect(b).not.toHaveProperty('reviewer_id');
    }
  });
  it('the company has no team id; a section is sent trimmed, and only when there is one; the words are trimmed, the body is not', () => {
    expect(proposalBody({ ...ok, section: ' Phones ', title: ' Snow days ', body: ' a \n' }, 'company', '', 'suggest')).toEqual({
      new_page: { place: 'company' },
      changes: { title: 'Snow days', one_line: 'What to say when a truck cannot get through.', body: ' a \n', section: 'Phones' },
      reason: 'What to say when a truck cannot get through.',
      source: { text: 'Depot meeting', date: '2026-12-07' },
    });
    expect(proposalBody(ok, 'team', TEAM, 'suggest').changes).not.toHaveProperty('section');
  });
  it('the mock core, which holds the real core\'s rules, takes exactly this', () => {
    const w: { origin: string | null; body: unknown }[] = [];
    const ctx = { PUBLIC: 'http://p', write: 'ok', shell: 'atlas', pages: {}, writes: w };
    for (const mode of ['publish', 'ask', 'suggest'] as const) {
      const a = proposalAnswer(JSON.stringify(proposalBody(ok, 'team', TEAM, mode)), 'http://p', ctx);
      expect(a.status, mode).toBe(201);
    }
    expect(proposalAnswer(JSON.stringify(proposalBody(ok, 'company', '', 'publish')), 'http://p', ctx).status).toBe(201);
    // a member cannot publish; the core says 403
    expect(proposalAnswer(JSON.stringify(proposalBody(ok, 'team', TEAM, 'publish')), 'http://p', { ...ctx, shell: 'atlasmember' }).status).toBe(403);
    expect(proposalAnswer(JSON.stringify(proposalBody(ok, 'team', TEAM, 'suggest')), 'http://p', { ...ctx, shell: 'atlasmember' }).status).toBe(201);
    // someone else's team is not found
    expect(proposalAnswer(JSON.stringify(proposalBody(ok, 'team', 'x'.repeat(8), 'suggest')), 'http://p', ctx).status).toBe(404);
    // another origin is refused
    expect(proposalAnswer(JSON.stringify(proposalBody(ok, 'team', TEAM, 'suggest')), 'http://evil', ctx).status).toBe(403);
  });
});

describe('what the core answers', () => {
  const made = (shell: string, mode: 'publish' | 'suggest') => proposalAnswer(JSON.stringify(proposalBody(ok, 'team', TEAM, mode)), 'http://p', { PUBLIC: 'http://p', write: 'ok', shell, pages: {}, writes: [] }).body;
  it('is read as who was asked and the page when it was published at once', () => {
    expect(parseProposalMade(JSON.parse(JSON.stringify(made('atlas', 'publish'))))).toEqual({ reviewer: 'Alex Example', pageId: expect.stringMatching(/^00000000-0000-4000-8000-0000000001\d\d$/) });
    expect(parseProposalMade(JSON.parse(JSON.stringify(made('atlasmember', 'suggest'))))).toEqual({ reviewer: 'Ana', pageId: null });
  });
  it('anything else is null (the write happened; it is not asked again)', () => {
    for (const v of [null, {}, { proposal: {} }, { proposal: { reviewer: { id: 'x', display_name: '', is_me: false } }, merged: null }, 'x']) expect(parseProposalMade(v), JSON.stringify(v)).toBeNull();
  });
  it('a 422 names fields, in our words only: the core\'s text is dropped', () => {
    expect(newFieldErrors({ error: { fields: [{ field: 'source.text', code: 'required', message: 'secret' }, { field: 'source.date', code: 'bad_format' }, { field: 'changes.title', code: 'too_long' }, { field: 'reason', code: 'required' }, { field: 'reviewer_id', code: 'not_allowed' }] } })).toEqual({ sourceText: 'required', sourceDate: 'bad_format', title: 'too_long', oneLine: 'required', other: 'bad_format' });
    // the core's own `body` is the body field; nobody to ask is said for "required" only
    expect(newFieldErrors({ error: { fields: [{ field: 'body', code: 'too_long' }] } })).toEqual({ body: 'too_long' });
    expect(newFieldErrors({ error: { fields: [{ field: 'reviewer_id', code: 'required' }] } })).toEqual({ reviewer: 'required' });
    expect(newFieldErrors({ error: { fields: [{ field: 'reviewer_id', code: 'not_allowed' }] } })).toEqual({ other: 'bad_format' });
    expect(newFieldErrors('x')).toEqual({});
    expect(newFieldErrors({ error: { fields: 'no' } })).toEqual({});
  });
  it.each([
    // [kind, sent (may it have reached the core?), what it is]
    ['signed_out', false, 'throws'], ['invalid', false, 'invalid'], ['not_allowed', false, 'refused'], ['not_found', false, 'gone'],
    ['bad_request', false, 'refused'], ['failed', false, 'refused'],
    ['conflict', true, 'refused'], ['conflict', false, 'refused'], ['failed', true, 'unsure'], ['unreachable', true, 'unsure'], ['unreachable', false, 'unreachable'],
  ] as const)('a %s (may have been sent: %s) is %s', async (kind, sent, want) => {
    const core = { send: async () => { throw new CoreError(kind, { error: { fields: [{ field: 'source.text', code: 'required' }] } }, sent); } };
    if (want === 'throws') await expect(createProposal(core, {}, null)).rejects.toMatchObject({ kind });
    else expect((await createProposal(core, {}, null)).kind).toBe(want);
  });
  it('a 2xx whose body cannot be read is made, with nobody named (the write happened)', async () => {
    const core = { send: async () => { throw new CoreError('failed', undefined, true, true); } };
    expect(await createProposal(core, {}, null)).toEqual({ kind: 'made', reviewer: null, pageId: null });
  });
  it('an answer that cannot be read is still made, with nobody named', async () => {
    expect(await createProposal({ send: async () => ({ nonsense: 1 }) }, {}, null)).toEqual({ kind: 'made', reviewer: null, pageId: null });
  });
  it('is sent with the browser\'s own Origin and to /api/proposals', async () => {
    const seen: unknown[] = [];
    await createProposal({ send: async (m, p, b, o) => (seen.push([m, p, b, o]), {}) }, { a: 1 }, 'http://localhost:44942');
    expect(seen).toEqual([['POST', '/api/proposals', { a: 1 }, 'http://localhost:44942']]);
  });
});
