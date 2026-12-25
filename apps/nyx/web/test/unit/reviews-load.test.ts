import { describe, expect, it } from 'vitest';
import { CoreError } from '#lib/server/core.ts';
import { act } from '#lib/server/proposalact.ts';
import { parseProposalList, parseProposalView } from '#lib/server/validate-reviews.ts'
import { ShapeError } from '#lib/server/validate.ts';
import { PR, decide, other, read, resetReviews } from '../mock/reviews.ts'
import { PAGES } from '../mock/fixtures.ts';

// The mock core answers in the real core's shapes: its answers are what these parsers are given.
const pages = () => structuredClone(PAGES) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ctx = (shell: string, p = pages()) => ({ PUBLIC: 'http://x', write: 'ok', shell, pages: p, writes: [] as { origin: string | null; body: unknown }[] });
const get = (shell: string, id: string) => (read(id, new URLSearchParams(), ctx(shell)) as { body: any }).body; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('a proposal as the core sends it', () => {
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

describe('what the core answers to a write', () => {
  const sender = (e: unknown) => ({ send: async () => { if (e instanceof Error) throw e; return e; } });
  const go = (e: unknown) => act(sender(e), 'POST', '/api/proposals', {}, 'http://x');
  it('a connection that never opened is "unreachable"; one that may have been used is "unsure"; so is a 5xx', async () => {
    expect(await go(new CoreError('unreachable', undefined, false))).toEqual({ kind: 'unreachable' });
    expect(await go(new CoreError('unreachable', undefined, true))).toEqual({ kind: 'unsure' });
    expect(await go(new CoreError('failed', undefined, true))).toEqual({ kind: 'unsure' });
  });
  it('a 2xx whose body cannot be read was done, and is not done again', async () => expect(await go(new CoreError('failed', undefined, true, true))).toEqual({ kind: 'ok', value: null }));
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

