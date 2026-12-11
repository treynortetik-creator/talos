import { describe, expect, it } from 'vitest';
import { WAITING_FROM, boardRow, changePanels, dayAt, isTab, nameOf, outcomeOf, recently, reviewKind, summaryOf, todayAt, waitingNote } from '#lib/reviewsview.ts';
import { parseProposal, parseProposalView, parseRow } from '#lib/server/validate-reviews.ts';
import { W } from '#lib/words.ts';
import { P, PAGES } from '../mock/fixtures.ts';
import { PR, read, resetReviews } from '../mock/reviews.ts';

const plain = (t: string): string => t.replace(/ /g, ' ');
const Z = 'Asia/Tokyo';
const ctx = (shell: string) => ({ PUBLIC: 'http://x', write: 'ok', shell, pages: structuredClone(PAGES) as Record<string, any>, writes: [] }); // eslint-disable-line @typescript-eslint/no-explicit-any
const one = (shell: string, n: number) => parseProposal((read(PR(n), new URLSearchParams(), ctx(shell)).body as { proposal: unknown }).proposal);
const full = (shell: string, n: number) => parseProposalView(read(PR(n), new URLSearchParams(), ctx(shell)).body);

describe('"Waiting [n] days" is drawn from five days (my choice, UI-SPEC section 8)', () => {
  it('says nothing before 5 days, and then the count', () => {
    expect(WAITING_FROM).toBe(5);
    expect([0, 1, 4].map(waitingNote)).toEqual([null, null, null]);
    expect([5, 6, 12].map(waitingNote)).toEqual(['Waiting 5 days', 'Waiting 6 days', 'Waiting 12 days']);
  });
});

describe('when, in the person\'s zone', () => {
  const today = '2026-12-08';
  it('today and yesterday say the time; anything older says the day', () => {
    expect(plain(recently('2026-12-08T00:20:00Z', Z, today))).toBe('today at 9:20 AM');
    expect(plain(recently('2026-12-07T06:20:00Z', Z, today))).toBe('yesterday at 3:20 PM');
    expect(plain(recently('2026-12-04T06:20:00Z', Z, today))).toBe('Dec 4');
    expect(plain(recently('2025-12-04T06:20:00Z', Z, today))).toBe('Dec 4, 2025');
  });
  it('a time late in the evening UTC is the next day in Tokyo', () => {
    expect(plain(recently('2026-12-07T16:00:00Z', Z, today))).toBe('today at 1:00 AM');
  });
  it('is said for a sentence', () => {
    expect(plain(dayAt('2026-12-07T06:20:00Z', Z, today))).toBe('Dec 7 at 3:20 PM');
    expect(plain(todayAt('2026-12-08T00:14:00Z', Z, today))).toBe('Today at 9:14 AM');
    expect(plain(todayAt('2026-12-07T06:14:00Z', Z, today))).toBe('Yesterday at 3:14 PM');
    expect(plain(todayAt('2026-12-01T06:14:00Z', Z, today))).toBe('Dec 1 at 3:14 PM');
  });
});

describe('the rows of the board', () => {
  resetReviews();
  const row = (n: number, tab: 'foryou' | 'yours' | 'decided' = 'foryou') => {
    resetReviews();
    return boardRow(parseRow((read(PR(n), new URLSearchParams(), ctx('atlas')).body as { proposal: unknown }).proposal, 'r'), tab, Z, new Date().toISOString().slice(0, 10));
  };
  it('For you: the place, why it is the person\'s, when; amber only from 5 days, and then in place of "Sent"', () => {
    const owner = row(2);
    expect(owner.waiting).toBe('Waiting 6 days');
    expect(owner.line).toBe('My team. You own this page.');
    expect(owner.href).toBe(`/reviews/${PR(2)}`);
    const curator = row(1);
    expect(curator.waiting).toBeNull();
    expect(curator.line).toMatch(/^My team\. You're the curator\. Sent (yesterday|today) at /);
    expect(curator.what).toBe('Ben: Finance changed the limit on the 18th. Two customers were told the old one.');
  });
  it('Yours: an open one she may decide opens its review, the others the suggestion\'s page', () => {
    expect(row(4, 'yours').href).toBe(`/reviews/${PR(4)}`);
    expect(row(4, 'yours').what.startsWith('You: ')).toBe(true);
    expect(row(16, 'yours').href).toBe(`/suggestion/${PR(16)}`);
    expect(row(16, 'yours').chip).toEqual({ text: 'Question', tone: 'amber' });
  });
  it('Decided: the state, who, and when', () => {
    expect(plain(row(13, 'decided').line)).toMatch(/^My team\. Rejected by you, (today|yesterday|[A-Z][a-z]{2} \d+)/);
    expect(row(13, 'decided').chip).toEqual({ text: 'Rejected', tone: 'brick' });
  });
  it('the tabs are three words and nothing else', () => {
    expect(['foryou', 'yours', 'decided'].every(isTab)).toBe(true);
    expect(['', 'all', 'waiting', null].some(isTab)).toBe(false);
  });
});

describe('which screen a review is', () => {
  it('open and hers to decide: the decision; her own: the own-change screen', () => {
    expect(reviewKind(one('atlas', 1))).toBe('open');
    expect(reviewKind(one('atlas', 4))).toBe('own');
    expect(reviewKind(one('atlas', 12))).toBe('own');
  });
  it('a member who only suggested it is sent to the suggestion\'s page', () => {
    expect(reviewKind(one('atlasmember', 1))).toBe('mineOnly');
  });
  it('decided by her: already decided; her own approval: done; somebody else\'s: theirs', () => {
    expect(reviewKind(one('atlas', 6))).toBe('decidedByMe');
    expect(reviewKind(one('atlas', 13))).toBe('decidedByMe');
    expect(reviewKind(one('atlas', 11))).toBe('ownDone');
    expect(reviewKind(one('atlas', 7))).toBe('decidedByOther');
  });
  it('a question she asked, taken back, run out', () => {
    expect(reviewKind(one('atlas', 5))).toBe('asked');
    expect(reviewKind(one('atlas', 15))).toBe('closed');
    expect(reviewKind(one('atlas', 17))).toBe('closed');
  });
});

describe('what last happened', () => {
  it('who decided, as what, and when; who asked; who took it back', () => {
    expect(outcomeOf(one('atlas', 7))).toMatchObject({ did: 'approved', who: { name: 'Alex Example' }, asOwner: true });
    expect(outcomeOf(one('atlas', 13))).toMatchObject({ did: 'rejected', who: { name: 'Ana', me: true }, asOwner: false });
    expect(outcomeOf(one('atlas', 5))).toMatchObject({ did: 'asked', who: { name: 'Ana' } });
    expect(outcomeOf(one('atlas', 15))).toMatchObject({ did: 'withdrawn' });
    expect(outcomeOf(one('atlas', 1))).toBeNull();
  });
  it('a person is "You" for themselves', () => {
    expect(nameOf({ name: 'Ana', first: 'Ana', me: true })).toBe('You');
    expect(nameOf({ name: 'Ben', first: 'Ben', me: false })).toBe('Ben');
    expect(nameOf(null, 'x')).toBe('x');
  });
});

describe('the change of a proposal', () => {
  it('is two panels, with what goes away crossed out; and the plainest old and new words', () => {
    const v = full('atlas', 1);
    const p = changePanels(v);
    expect(p).not.toBe('tooLarge');
    expect(summaryOf(v)).toEqual({ old: 'A line about return labels.', neu: 'A line about return labels, and the new limit of 45 days.' });
  });
  it('too large is said, and has no old or new words', () => {
    const v = full('atlas', 10);
    expect(changePanels(v)).toBe('tooLarge');
    expect(summaryOf(v)).toEqual({ old: null, neu: null });
    expect(W.review.tooLarge).toBe('The change is too large to show.');
  });
  it('words of the page that did not change leave no rows', () => {
    const v = { ...full('atlas', 1), diffText: '' };
    expect(changePanels(v)).toEqual({ left: [], right: [], removed: 0, added: 0 });
    void P;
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
