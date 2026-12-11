// The set-up answer's load, with the core stood in for: a core that has no /api/setup-status (a 404) is "set-up isn't ready on this server", not a broken page.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '#lib/server/core.ts';
import { SETUP } from '../mock/fixtures.ts';

const state = vi.hoisted(() => ({ answer: undefined as unknown, error: undefined as unknown }));
vi.mock('../../src/lib/server/load.ts', () => ({
  requireSession: () => ({ cookie: 'c' }),
  checked: <T>(f: () => T): T => f(),
  failWith: (e: unknown) => {
    throw e;
  },
  coreFor: () => ({
    get: async () => {
      if (state.error) throw state.error;
      return state.answer;
    },
  }),
}));

const run = async (poll = false) => {
  const { loadSetupStatus } = await import('../../src/lib/server/setup-load.ts');
  const e = { locals: { session: { cookie: 'c' } }, url: new URL('http://x/setup'), isDataRequest: false };
  return loadSetupStatus(e as never, { pollAddress: poll });
};
const thrown = async (f: () => Promise<unknown>): Promise<{ status?: number; location?: string; body?: unknown }> => {
  try {
    await f();
  } catch (e) {
    return e as { status?: number; location?: string; body?: unknown };
  }
  throw new Error('nothing was thrown');
};

describe('the set-up answer when the core has none yet (404)', () => {
  beforeEach(() => {
    state.error = undefined;
    state.answer = JSON.parse(JSON.stringify(SETUP.asking3));
  });
  it('reads it as ever when the core answers', async () => {
    expect((await run()).answered).toBe(3);
  });
  it('sends a page to the one plain screen, "set-up isn\'t ready here"', async () => {
    state.error = new CoreError('not_found');
    expect(await thrown(() => run())).toMatchObject({ status: 303, location: '/setup/not-ready' });
  });
  it('answers the poll address 404 (it does not follow a redirect)', async () => {
    state.error = new CoreError('not_found');
    expect(await thrown(() => run(true))).toMatchObject({ status: 404 });
  });
  it('every other failure is still its own: it is not mistaken for "not ready"', async () => {
    for (const kind of ['unreachable', 'failed', 'signed_out'] as const) {
      state.error = new CoreError(kind);
      const e = await thrown(() => run());
      expect(e, kind).toBeInstanceOf(CoreError);
    }
  });
});
