import { describe, expect, it } from 'vitest';
import { outcomeOf } from '#lib/reviewsview.ts'
import { parseProposal } from '#lib/server/validate-reviews.ts'
import { PAGES } from '../mock/fixtures.ts';
import { PR, read } from '../mock/reviews.ts';

const ctx = (shell: string) => ({ PUBLIC: 'http://x', write: 'ok', shell, pages: structuredClone(PAGES) as Record<string, any>, writes: [] }); // eslint-disable-line @typescript-eslint/no-explicit-any
const one = (shell: string, n: number) => parseProposal((read(PR(n), new URLSearchParams(), ctx(shell)).body as { proposal: unknown }).proposal);

describe('who decided first, as the core says', () => {
  it('is what the proposal says, and "unknown" when it says nothing (never "approved" by guess)', async () => {
    const { beatenOf } = await import('#lib/reviewsview.ts');
    expect(beatenOf(null)).toEqual({ did: 'unknown', who: null, asOwner: null, at: null });
    expect(beatenOf(outcomeOf(one('atlas', 13)))).toMatchObject({ did: 'rejected', who: 'You', asOwner: false });
    expect(beatenOf(outcomeOf(one('atlas', 7)))).toMatchObject({ did: 'approved', who: 'Alex Example', asOwner: true });
    expect(beatenOf(outcomeOf(one('atlas', 5)))).toMatchObject({ did: 'asked', who: 'You' });
  });
});
