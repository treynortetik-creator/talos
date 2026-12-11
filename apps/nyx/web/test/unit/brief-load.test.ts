// The earlier-brief load, with the core stood in for: a text that was cut is passed on as cut, so the page can say so.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '#lib/server/core.ts';
import { B, BRIEFS, BRIEF_ON, ME, ZONE } from '../mock/fixtures.ts';

const state = vi.hoisted(() => ({ brief: undefined as unknown, error: undefined as unknown, errorOn: 'both' as 'list' | 'brief' | 'both' }));
vi.mock('../../src/lib/server/load.ts', () => ({
  requireSession: (e: { locals: { session: unknown } }) => e.locals.session,
  checked: <T>(f: () => T): T => f(),
  failWith: (e: unknown) => {
    throw e;
  },
  coreFor: () => ({
    get: async (path: string) => {
      const list = path.startsWith('/api/briefs?');
      if (state.error && (state.errorOn === 'both' || state.errorOn === (list ? 'list' : 'brief'))) throw state.error;
      return list ? { items: [{ id: B(1), date: '2026-12-07' }] } : state.brief;
    },
  }),
}));

const run = async (): Promise<{ brief: { truncated: boolean } | null }> => {
  const { load } = await import('../../src/routes/(app)/brief/[date]/+page.server.ts');
  return (load as unknown as (e: unknown) => Promise<{ brief: { truncated: boolean } | null }>)({ params: { date: '2026-12-07' }, locals: { session: { token: 't' } }, parent: async () => ({ shell: { person: ME, company: 'Quillon Works', team: 'Dispatch', zone: ZONE, zoneSet: true, reviewsWaiting: 3 } }) });
};

describe('an earlier brief, as loaded', () => {
  beforeEach(() => {
    expect(BRIEF_ON['2026-12-07']).toBe(B(1));
  });
  it('is whole when nothing was cut', async () => {
    state.error = undefined;
    state.brief = JSON.parse(JSON.stringify(BRIEFS[B(1)]));
    expect((await run()).brief?.truncated).toBe(false);
  });
  it('says it was cut when a text was', async () => {
    const long = JSON.parse(JSON.stringify(BRIEFS[B(1)])) as { parts: { today: { text: string }[] } };
    long.parts.today[0]!.text = 'y'.repeat(30_000);
    state.brief = long;
    expect((await run()).brief?.truncated).toBe(true);
  });
});

describe('a core with no brief routes yet (404)', () => {
  it('is "not ready here" (no brief), whether the day\'s list or the brief itself is what the core has no address for', async () => {
    for (const errorOn of ['list', 'brief', 'both'] as const) {
      state.brief = JSON.parse(JSON.stringify(BRIEFS[B(1)]));
      state.error = new CoreError('not_found');
      state.errorOn = errorOn;
      expect(await run(), errorOn).toEqual({ brief: null });
    }
  });
  it('every other failure is still its own, never mistaken for it', async () => {
    state.errorOn = 'both';
    for (const kind of ['unreachable', 'failed', 'signed_out'] as const) {
      state.error = new CoreError(kind);
      await expect(run(), kind).rejects.toBeInstanceOf(CoreError);
    }
  });
});
