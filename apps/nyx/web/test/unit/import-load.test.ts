// The server side of the import screens, with the core stood in for: what is asked of it (every call is made here, never from the browser), how each answer ends,
// and what the five actions (cancel a waiting import, commit, cancel, release, undo) say for each answer of the core.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/lib/server/core.ts';
import { PATHS } from '../../src/lib/server/paths.ts';
import { resetImports } from '../mock/imports.ts';

const ID = '1a2b3c4d-5e6f-4a7b-8c9d-000000000001';
const state = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body?: unknown; origin?: string | null }[],
  get: undefined as undefined | ((path: string) => unknown),
  send: undefined as undefined | ((method: string, path: string, body: unknown) => unknown),
}));

vi.mock('../../src/lib/server/load.ts', async () => {
  const { CoreError: Err } = await import('../../src/lib/server/core.ts');
  const { ShapeError: Shape } = await import('../../src/lib/server/validate.ts');
  return {
    requireSession: (e: { locals: { session: unknown } }) => {
      if (!e.locals.session) throw Object.assign(new Error('to sign in'), { signedOut: true });
      return e.locals.session;
    },
    signedOut: () => {
      throw Object.assign(new Error('to sign in'), { signedOut: true });
    },
    checked: <T>(f: () => T): T => {
      try {
        return f();
      } catch (e) {
        if (e instanceof Shape) throw new Err('failed');
        throw e;
      }
    },
    failWith: (e: unknown) => {
      throw Object.assign(new Error('failWith'), { cause: e });
    },
    coreFor: () => ({
      get: async (path: string) => {
        state.calls.push({ method: 'GET', path });
        return state.get!(path);
      },
      send: async (method: string, path: string, body: unknown, origin: string | null) => {
        state.calls.push({ method, path, body, origin });
        return state.send!(method, path, body);
      },
    }),
  };
});

const run = (over: Record<string, unknown> = {}) => ({
  id: ID, state: 'previewed', place: { kind: 'mine', id: null, name: 'Mine' }, created_at: '2026-11-27T10:00:00Z', expires_at: '2026-11-28T10:00:00Z',
  counts: { files: 12, new: 6, changed: 2, same: 1, duplicate: 0, skipped: 2, refused: 1 }, reasons: [{ reason: 'hidden', count: 2 }, { reason: 'secret', count: 1 }], sections: [{ name: 'Glaze', count: 3 }],
  links: { total: 5, resolved: 4, unresolved: 1, ambiguous: 0 }, result: null, ...over,
});
const cookies = (flash?: string) => {
  const log: string[] = [];
  return { get: (n: string) => (n === 'nyx-flash' ? flash : undefined), delete: (n: string) => void log.push(`delete:${n}`), set: (n: string, v: string) => void log.push(`set:${n}=${v}`), log };
};
const form = (o: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
};
const ev = (path: string, o: { search?: string; signedIn?: boolean; flash?: string; fd?: FormData; params?: Record<string, string> } = {}) => {
  const c = cookies(o.flash);
  const request = new Request(`http://localhost${path}${o.search ?? ''}`, o.fd ? { method: 'POST', body: o.fd, headers: { origin: 'http://localhost' } } : {});
  return {
    url: new URL(`http://localhost${path}${o.search ?? ''}`), request, cookies: c, params: o.params ?? { id: ID }, isDataRequest: false, locals: { session: o.signedIn === false ? null : { cookie: 't' } },
    depends: vi.fn(), parent: async () => ({ shell: { zone: 'UTC' } }),
  };
};
const thrown = async (f: () => Promise<unknown>): Promise<any> => f().then(() => null, (e: unknown) => e); // eslint-disable-line @typescript-eslint/no-explicit-any
type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeEach(() => {
  state.calls = [];
  state.get = () => {
    throw new CoreError('failed');
  };
  state.send = () => ({ import: run() });
  resetImports('');
});

describe('Choose: cancel a waiting import', () => {
  const act = async (fd: FormData) => (await import('../../src/lib/server/import-load.ts')).chooseActions.cancel(ev('/import', { fd }) as never) as Promise<Any>;
  it('a 409 (already being written) and any other failure say so; nothing is claimed', async () => {
    state.send = () => {
      throw new CoreError('conflict', { error: { code: 'not_cancellable' } }, true);
    };
    expect(((await act(form({ id: ID }))) as Any).data.screen).toBe('failed');
    state.send = () => {
      throw new CoreError('unreachable', undefined, true);
    };
    expect(((await act(form({ id: ID }))) as Any).data.screen).toBe('failed');
  });
});

describe('the run\'s actions', () => {
  const acts = async () => (await import('../../src/lib/server/import-load.ts')).runActions;
  const call = async (name: 'commit' | 'cancel' | 'release' | 'undo', fd: FormData = form({})) => (await acts())[name](ev(`/import/${ID}`, { fd }) as never) as Promise<Any>;
  const conflict = (code: string) => () => {
    throw new CoreError('conflict', { error: { code } }, true);
  };

  describe('commit', () => {
    it('POSTs the commit with the browser\'s Origin, an empty body, and says what the run is now', async () => {
      state.send = () => ({ import: run({ state: 'done', result: { created: 6, updated: 2, unchanged: 1, skipped: 2, refused: 1, archived_left_alone: 0, links_resolved: 4, links_unresolved: 1 } }) });
      const r = await call('commit');
      expect(state.calls).toEqual([{ method: 'POST', path: PATHS.importCommit(ID), body: {}, origin: 'http://localhost' }]);
      expect(r).toEqual({ screen: 'committed', state: 'done' });
      state.send = () => ({ import: run({ state: 'committing' }) });
      expect(await call('commit')).toEqual({ screen: 'committed', state: 'committing' });
    });
    it('a commit that may have been sent (it timed out, or the core failed) is not "failed": the run is read again, and says what it is', async () => {
      for (const e of [new CoreError('unreachable', undefined, true), new CoreError('failed', undefined, true), new CoreError('conflict', { error: { code: 'other' } }, true)]) {
        state.send = () => {
          throw e;
        };
        expect(await call('commit'), e.kind).toEqual({ screen: 'committed', state: 'unknown' });
      }
    });
    it('a commit that was never sent (the core could not be reached) is a failure, and nothing is claimed', async () => {
      state.send = () => {
        throw new CoreError('unreachable', undefined, false);
      };
      expect((await call('commit')).data).toEqual({ screen: 'commitFailed' });
      state.send = () => {
        throw new CoreError('bad_request', undefined, false);
      };
      expect((await call('commit')).data).toEqual({ screen: 'commitFailed' });
    });
  });

  describe('cancel', () => {
    it('DELETEs the run, leaves a note for the next page, and goes back to Choose', async () => {
      const e = ev(`/import/${ID}`, { fd: form({}) });
      const r = await thrown(async () => (await acts()).cancel(e as never));
      expect(state.calls).toEqual([{ method: 'DELETE', path: PATHS.importOne(ID), body: undefined, origin: 'http://localhost' }]);
      expect(r).toMatchObject({ status: 303, location: '/import' });
      expect(e.cookies.log).toEqual(['set:nyx-flash=import-cancelled']);
    });
  });

  describe('release', () => {
    it('POSTs the chosen paths and says how many the core brought back (its own count, not the paths sent)', async () => {
      state.send = () => ({ import: run({ reasons: [{ reason: 'secret_blanked', count: 2 }] }) });
      const r = await call('release', form({ path: ['Wifi.md', 'Keys.md', 'Gone.md'] }));
      expect(state.calls).toEqual([{ method: 'POST', path: PATHS.importRelease(ID), body: { paths: ['Wifi.md', 'Keys.md', 'Gone.md'] }, origin: 'http://localhost' }]);
      expect(r).toEqual({ screen: 'released', n: 2 });
    });
    it('a path list over the core\'s 5,000, or paths that are not text, never go', async () => {
      const many = Array.from({ length: 5001 }, (_, i) => `f${i}.md`);
      expect((await call('release', form({ path: many }))).data).toEqual({ screen: 'noneChosen' });
      const fd = new FormData();
      fd.append('path', new File(['x'], 'a.md'));
      expect((await call('release', fd)).data).toEqual({ screen: 'noneChosen' });
      expect(state.calls).toEqual([]);
    });
  });

  describe('undo', () => {
    it('POSTs the undo and reads the core\'s counts and its own words', async () => {
      state.send = () => ({ import: run({ state: 'done' }), undo: { archived: 6, restored: 2, kept_edited: 3, kept_ids: [ID] }, words: '3 pages kept because they were edited after the import' });
      const r = await call('undo');
      expect(state.calls).toEqual([{ method: 'POST', path: PATHS.importUndo(ID), body: {}, origin: 'http://localhost' }]);
      expect(r).toEqual({ screen: 'undone', archived: 6, restored: 2, words: '3 pages kept because they were edited after the import' });
    });
    it('each 409 has its own line (not_done, too_late); a 503 busy is safe to try again', async () => {
      for (const [code, screen] of [['not_done', 'undoNotDone'], ['too_late', 'undoTooLate']] as const) {
        state.send = conflict(code);
        expect((await call('undo')).data, code).toEqual({ screen });
      }
      state.send = () => {
        throw new CoreError('unreachable', { error: { code: 'busy' } }, true);
      };
      expect((await call('undo')).data).toEqual({ screen: 'undoBusy' });
    });
    it('any other failure says nothing was changed; a wrong shape is the same', async () => {
      state.send = () => {
        throw new CoreError('unreachable', undefined, true);
      };
      expect((await call('undo')).data).toEqual({ screen: 'undoFailed' });
      state.send = () => ({ import: run(), undo: { archived: 'x' } });
      expect((await call('undo')).data).toEqual({ screen: 'undoFailed' });
    });
  });

  it('every action ends at sign-in when signed out, and the core is not asked', async () => {
    for (const name of ['commit', 'cancel', 'release', 'undo'] as const) {
      const e = ev(`/import/${ID}`, { fd: form({ path: 'a.md' }), signedIn: false });
      expect((await thrown(async () => (await acts())[name](e as never)))?.signedOut, name).toBe(true);
    }
    expect(state.calls).toEqual([]);
  });
});
