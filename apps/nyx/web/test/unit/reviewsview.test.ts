import { describe, expect, it } from 'vitest';
import { changePanels, outcomeOf, reviewKind, summaryOf } from '#lib/reviewsview.ts';
import { parseProposal, parseProposalView } from '#lib/server/validate-reviews.ts';
import { PAGES } from '../mock/fixtures.ts';
import { PR, read } from '../mock/reviews.ts';

const ctx = (shell: string) => ({ PUBLIC: 'http://x', write: 'ok', shell, pages: structuredClone(PAGES) as Record<string, any>, writes: [] }); // eslint-disable-line @typescript-eslint/no-explicit-any
const one = (shell: string, n: number) => parseProposal((read(PR(n), new URLSearchParams(), ctx(shell)).body as { proposal: unknown }).proposal);
const full = (shell: string, n: number) => parseProposalView(read(PR(n), new URLSearchParams(), ctx(shell)).body);

describe('which screen a review is', () => {
  it('open and hers to decide: the decision; her own: the own-change screen', () => {
    expect(reviewKind(one('atlas', 1))).toBe('open');
    expect(reviewKind(one('atlas', 4))).toBe('own');
    expect(reviewKind(one('atlas', 12))).toBe('own');
  });
  it('a member who only suggested it is sent to the suggestion\'s page', () => {
    expect(reviewKind(one('atlasmember', 1))).toBe('mineOnly');
  });
});

describe('the change of a proposal', () => {
  it('is two panels, with what goes away crossed out; and the plainest old and new words', () => {
    const v = full('atlas', 1);
    const p = changePanels(v);
    expect(p).not.toBe('tooLarge');
    expect(summaryOf(v)).toEqual({ old: 'A line about return labels.', neu: 'A line about return labels, and the new limit of 45 days.' });
  });
});

describe('who decided first, as the core says', () => {
  it('is what the proposal says, and "unknown" when it says nothing (never "approved" by guess)', async () => {
    const { beatenOf } = await import('#lib/reviewsview.ts');
    expect(beatenOf(null)).toEqual({ did: 'unknown', who: null, asOwner: null, at: null });
    expect(beatenOf(outcomeOf(one('atlas', 13)))).toMatchObject({ did: 'rejected', who: 'You', asOwner: false });
    expect(beatenOf(outcomeOf(one('atlas', 7)))).toMatchObject({ did: 'approved', who: 'Alex Example', asOwner: true });
    expect(beatenOf(outcomeOf(one('atlas', 5)))).toMatchObject({ did: 'asked', who: 'You' });
  });
});
