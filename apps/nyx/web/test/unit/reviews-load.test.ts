import { describe, expect, it } from 'vitest';
import { CoreError } from '#lib/server/core.ts';
import { act } from '#lib/server/proposalact.ts';
import { parseProposalConflict, parseProposalList, parseProposalView } from '#lib/server/validate-reviews.ts';
import { ShapeError } from '#lib/server/validate.ts';
import { clearAllDrafts, readWords, suggestDraftKey, writeWords, wordsKey } from '#lib/draft.ts';
import { PR, answer, decide, other, read, resetReviews, resubmit, withdraw } from '../mock/reviews.ts';
import { PAGES } from '../mock/fixtures.ts';

// The mock core answers in the real core's shapes: its answers are what these parsers are given.
const pages = () => structuredClone(PAGES) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ctx = (shell: string, p = pages()) => ({ PUBLIC: 'http://x', write: 'ok', shell, pages: p, writes: [] as { origin: string | null; body: unknown }[] });
const get = (shell: string, id: string) => (read(id, new URLSearchParams(), ctx(shell)) as { body: any }).body; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('a proposal as the core sends it', () => {
  it('is read whole: who asked, who was asked, who decided, the words, the revision and what the person may do', () => {
    resetReviews();
    const v = parseProposalView(get('atlas', PR(1)));
    const p = v.proposal;
    expect(p).toMatchObject({ id: PR(1), kind: 'change', state: 'open', revision: 1, baseVersion: 1, pageMoved: false, decideAs: ['curator'], selfApproved: false });
    expect(p.proposer).toMatchObject({ name: 'Ben', me: false });
    expect(p.reviewer).toMatchObject({ name: 'Alex Example', me: false });
    expect(p.can).toEqual({ withdraw: false, decide: true, answer: false, resubmit: false });
    expect(p.reviewBy).toBeNull();
    expect(p.source).toEqual({ text: 'Depot meeting notes', link: null, date: '2026-12-04' });
    expect(p.events.map((e) => e.kind)).toEqual(['created']);
    expect(v.baseBody).toContain('A line about return labels.');
    expect(v.proposedBody).toContain('the new limit of 45 days');
    expect(v.diffText.startsWith('--- base (version 1)\n+++ proposed\n@@')).toBe(true);
    expect(v.fields).toEqual([]); // (the source is told on its own line)
    expect(v.current).toBeNull();
  });
  it('a wrong shape is a ShapeError, never half a screen', () => {
    resetReviews();
    const good = get('atlas', PR(1));
    for (const [path, mutate] of [
      ['state', (b: any) => (b.proposal.state = 'sleeping')], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['revision', (b: any) => (b.proposal.revision = '1')], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['can', (b: any) => delete b.proposal.can], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['diff', (b: any) => (b.diff.body.text = null)], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['proposer', (b: any) => (b.proposal.proposer = { display_name: '' })], // eslint-disable-line @typescript-eslint/no-explicit-any
      ['decide_as', (b: any) => (b.proposal.decide_as = ['boss'])], // eslint-disable-line @typescript-eslint/no-explicit-any
    ] as const) {
      const b = JSON.parse(JSON.stringify(good));
      mutate(b);
      expect(() => parseProposalView(b), path).toThrow(ShapeError);
    }
    expect(() => parseProposalView(null)).toThrow(ShapeError);
    expect(() => parseProposalList({ counts: {}, items: [] })).toThrow(ShapeError);
  });
});

describe('the owner and curators of a page, and the pages to check again', () => {
  it('a 409 about a proposal says which, and carries the proposal when it can be read', () => {
    resetReviews();
    const c = ctx('atlas');
    decide(PR(1), JSON.stringify({ decision: 'reject', note: 'No.', revision: 1 }), 'http://x', c);
    const again = decide(PR(1), JSON.stringify({ decision: 'reject', note: 'No.', revision: 1 }), 'http://x', c);
    expect(again.status).toBe(409);
    const parsed = parseProposalConflict(again.body);
    expect(parsed?.code).toBe('already_decided');
    expect(parsed?.proposal?.state).toBe('rejected');
    expect(parseProposalConflict({ error: { code: 'proposer_left', proposal: 'junk' } })).toEqual({ code: 'proposer_left', proposal: null });
    expect(parseProposalConflict('junk')).toBeNull();
  });
});

describe('what the core answers to a write', () => {
  const sender = (e: unknown) => ({ send: async () => { if (e instanceof Error) throw e; return e; } });
  const go = (e: unknown) => act(sender(e), 'POST', '/api/proposals', {}, 'http://x');
  it('a refusal, and a 404, say nothing was done', async () => {
    expect(await go(new CoreError('not_allowed'))).toEqual({ kind: 'refused' });
    expect(await go(new CoreError('bad_request'))).toEqual({ kind: 'refused' });
    expect(await go(new CoreError('not_found'))).toEqual({ kind: 'gone' });
  });
  it('a connection that never opened is "unreachable"; one that may have been used is "unsure"; so is a 5xx', async () => {
    expect(await go(new CoreError('unreachable', undefined, false))).toEqual({ kind: 'unreachable' });
    expect(await go(new CoreError('unreachable', undefined, true))).toEqual({ kind: 'unsure' });
    expect(await go(new CoreError('failed', undefined, true))).toEqual({ kind: 'unsure' });
  });
  it('a 2xx whose body cannot be read was done, and is not done again', async () => expect(await go(new CoreError('failed', undefined, true, true))).toEqual({ kind: 'ok', value: null }));
  it('signed out ends the whole answer', async () => {
    await expect(go(new CoreError('signed_out'))).rejects.toBeInstanceOf(CoreError);
    await expect(go(new Error('bug'))).rejects.toThrow('bug');
  });
  it('a 409 is the page moving, or the proposal having moved on', async () => {
    resetReviews();
    const moved = (await go(new CoreError('conflict', decide(PR(3), JSON.stringify({ decision: 'approve', revision: 1 }), 'http://x', ctx('atlas')).body, true))) as { kind: string; page: { version: number } | null; version: number };
    expect(moved.kind).toBe('moved');
    expect(moved.version).toBe(2);
    expect(moved.page?.version).toBe(2);
    const left = await go(new CoreError('conflict', decide(PR(9), JSON.stringify({ decision: 'approve', revision: 1 }), 'http://x', ctx('atlas')).body, true));
    expect(left).toMatchObject({ kind: 'decided', code: 'proposer_left' });
    const changed = (() => { other(PR(14), 'revises', pages()); return null; })();
    void changed;
    expect(await go(new CoreError('conflict', { error: { code: 'weird' } }, true))).toMatchObject({ kind: 'decided', code: 'weird', proposal: null });
  });
});

describe('the words kept on the device', () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; } } as unknown as Storage;
  };
  it('are written and read back by name, and only when they are all text', () => {
    const s = store();
    const key = suggestDraftKey('abc123', 'page-1');
    expect(key).toBe('nyx-draft:abc123:suggest-page-1');
    expect(readWords(s, key, ['a', 'b'])).toBeNull();
    expect(writeWords(s, key, { a: 'x', b: 'y' })).toBe(true);
    expect(readWords(s, key, ['a', 'b'])).toEqual({ a: 'x', b: 'y' });
    expect(readWords(s, key, ['a', 'c'])).toBeNull();
    s.setItem(key, '{"a":1,"b":"y"}');
    expect(readWords(s, key, ['a', 'b'])).toBeNull();
    s.setItem(key, 'not json');
    expect(readWords(s, key, ['a', 'b'])).toBeNull();
  });
  it('go with every other draft at sign-out', () => {
    const s = store();
    writeWords(s, wordsKey('p', 'suggest-1'), { a: 'x' });
    writeWords(s, wordsKey('p', 'review-2-reject'), { note: 'x' });
    s.setItem('other', 'kept');
    clearAllDrafts(s);
    expect(s.length).toBe(1);
  });
});

