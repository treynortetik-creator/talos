// The Mine load, with the core and the screen's own arithmetic stood in for: a Mine that cannot be drawn is a failed Mine, never a good one.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { START } from '../mock/fixtures.ts';
import { parseMe } from '../../src/lib/server/validate.ts';
import { ME_BODY } from '../mock/fixtures.ts';

const state = vi.hoisted(() => ({ answer: undefined as unknown, throwing: false, status: 200 }));

vi.mock('../../src/lib/server/load.ts', () => ({
  requireSession: (e: { locals: { session: unknown } }) => e.locals.session,
  checked: <T>(f: () => T): T => f(),
  coreFor: () => ({ get: async () => { if (state.status === 200) return state.answer; const { CoreError } = await import('../../src/lib/server/core.ts'); throw new CoreError(state.status === 401 ? 'signed_out' : 'failed'); } }),
}));
vi.mock('../../src/lib/server/core.ts', () => ({ CoreError: class extends Error { constructor(readonly kind: string) { super(kind); } } }));
vi.mock('../../src/lib/mine.ts', async (orig) => {
  const real = await orig<typeof import('../../src/lib/mine.ts')>();
  return { ...real, mineView: (...a: Parameters<typeof real.mineView>) => { if (state.throwing) throw new Error('cannot be drawn'); return real.mineView(...a); } };
});

const run = async (): Promise<{ ok: boolean; kind?: string }> => {
  const { load } = await import('../../src/routes/(app)/+page.server.ts');
  const locals = { session: { cookie: 't' } };
  const cookies = { get: () => undefined, delete: () => {} };
  const result = (load as unknown as (e: unknown) => { mine: Promise<{ ok: boolean; kind?: string }> })({ locals, cookies, parent: async () => ({ shell: parseMe(JSON.parse(JSON.stringify(ME_BODY))) }) });
  return (await result).mine;
};

describe('how Mine ends', () => {
  beforeEach(() => {
    state.answer = JSON.parse(JSON.stringify(START.arrived));
    state.throwing = false;
    state.status = 200;
  });
  it('arrived in full and well: ok', async () => {
    expect(await run()).toMatchObject({ ok: true });
  });
  it('a Mine whose view cannot be made is a failed Mine', async () => {
    state.throwing = true;
    expect(await run()).toMatchObject({ ok: false, kind: 'failed' });
  });
  it('a wrong shape from the core is failed too', async () => {
    state.answer = { ...(state.answer as object), generated_at: 5 };
    expect(await run()).toMatchObject({ ok: false, kind: 'failed' });
  });
  it('signed out is its own kind, not a failure', async () => {
    state.status = 401;
    expect(await run()).toMatchObject({ ok: false, kind: 'signed_out' });
  });
});
