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

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const run = (over: Record<string, unknown> = {}) => ({
  id: ID, state: 'previewed', place: { kind: 'mine', id: null, name: 'Mine' }, created_at: '2026-11-27T10:00:00Z', expires_at: '2026-11-28T10:00:00Z',
  counts: { files: 12, new: 6, changed: 2, same: 1, duplicate: 0, skipped: 2, refused: 1 }, reasons: [{ reason: 'hidden', count: 2 }, { reason: 'secret', count: 1 }], sections: [{ name: 'Glaze', count: 3 }],
  links: { total: 5, resolved: 4, unresolved: 1, ambiguous: 0 }, result: null, ...over,
});
const item = (path: string, action = 'new', over: Record<string, unknown> = {}) => ({ path, title: path, action, reason: null, section: null, page_id: null, ...over });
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

describe('Choose: the places, the waiting imports, and what to say first', () => {
  const choose = async (o: Parameters<typeof ev>[1] = {}) => (await import('../../src/lib/server/import-load.ts')).loadChoose(ev('/import', o) as never) as Promise<Any>;
  const answers = (over: Record<string, unknown> = {}) => (path: string) => {
    if (path === PATHS.importPlaces) return over.places ?? { places: [{ kind: 'mine', id: null, name: 'Mine' }] };
    if (path === PATHS.importRuns('previewed')) return over.list ?? { imports: [] };
    if (path === PATHS.importRuns('done')) return over.done ?? { imports: [] };
    throw new CoreError('failed');
  };
  it('asks for the places and the waiting imports of mine, on the server', async () => {
    state.get = answers();
    const r = await choose();
    expect(state.calls.map((c) => c.path)).toEqual([PATHS.importPlaces, PATHS.importRuns('previewed'), PATHS.importRuns('done')]);
    expect(r).toMatchObject({ places: [{ kind: 'mine', id: null, name: 'Mine' }], waiting: [], error: null, cancelled: false, zone: 'UTC' });
  });
  it('the recent imports are the done ones that can be undone, or whose undo is started and not finished; nothing else', async () => {
    const done = (n: number, over: Record<string, unknown> = {}) => run({ id: `1a2b3c4d-5e6f-4a7b-8c9d-00000000010${n}`, state: 'done', committed_at: '2026-11-27T09:00:00Z', undo_until: null, ...over });
    const undo = (finished: boolean) => ({ started_at: '2026-11-27T09:30:00Z', done: 2, total: 8, finished });
    state.get = answers({ done: { imports: [done(1, { undo_until: '2026-11-28T09:00:00Z' }), done(2), done(3, { undo: undo(false) }), done(4, { undo: undo(true), undone_at: '2026-11-27T10:00:00Z' })] } });
    const r = await choose();
    expect(r.recent.map((x: { id: string }) => x.id.slice(-3))).toEqual(['101', '103']);
    expect(typeof r.now).toBe('string');
    // an empty answer, and a core that cannot say: no list, and the screen is still drawn
    state.get = answers({ done: { imports: [] } });
    expect((await choose()).recent).toEqual([]);
    state.get = answers();
    expect((await choose()).recent).toEqual([]);
  });
  it('the waiting imports are the ones the core lists, with their place and when', async () => {
    state.get = answers({ list: { imports: [run(), run({ id: '1a2b3c4d-5e6f-4a7b-8c9d-000000000002', place: { kind: 'team', id: '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', name: 'Atlas' } })] } });
    const r = await choose();
    expect(r.waiting.map((w: Any) => [w.id, w.place.name])).toEqual([[ID, 'Mine'], ['1a2b3c4d-5e6f-4a7b-8c9d-000000000002', 'Atlas']]);
  });
  it('a core with no list or no places yet (404) is Mine alone and none waiting, not an error', async () => {
    state.get = () => {
      throw new CoreError('not_found');
    };
    const r = await choose();
    expect(r.places).toEqual([{ kind: 'mine', id: null, name: 'Mine' }]);
    expect(r.waiting).toEqual([]);
    expect(r.waitingFailed).toBe(false);
  });
  it('a list that fails otherwise still lets the person import, and says it could not be read', async () => {
    state.get = (path) => {
      if (path === PATHS.importRuns('previewed')) throw new CoreError('unreachable', undefined, true);
      return answers()(path);
    };
    const r = await choose();
    expect(r.waiting).toEqual([]);
    expect(r.waitingFailed).toBe(true);
  });
  it('a place list that fails otherwise is the failed screen', async () => {
    state.get = (path) => {
      if (path === PATHS.importPlaces) throw new CoreError('unreachable', undefined, true);
      return answers()(path);
    };
    expect((await thrown(() => choose()))?.cause.kind).toBe('unreachable');
  });
  it('signed out is sent to sign in, before the core is asked', async () => {
    expect((await thrown(() => choose({ signedIn: false })))?.signedOut).toBe(true);
    expect(state.calls).toEqual([]);
  });
  it('a wrong shape is a failed screen, not a half-drawn one', async () => {
    state.get = answers({ places: { places: [{ kind: 'elsewhere' }] } });
    expect((await thrown(() => choose()))?.cause.kind).toBe('failed');
  });
  it('?error= is one of our own codes, or nothing', async () => {
    state.get = answers();
    expect((await choose({ search: '?error=too_large' })).error).toBe('too_large');
    expect((await choose({ search: '?error=too_many_imports' })).error).toBe('too_many_imports');
    for (const bad of ['?error=<b>x</b>', '?error=Nothing%20saved', '?error=constructor', '?error=']) expect((await choose({ search: bad })).error, bad).toBeNull();
  });
  it('the note after a cancel is said once, and only the cookie the server set', async () => {
    state.get = answers();
    const e = ev('/import', { flash: 'import-cancelled' });
    const r = (await (await import('../../src/lib/server/import-load.ts')).loadChoose(e as never)) as Any;
    expect(r.cancelled).toBe(true);
    expect(e.cookies.log).toEqual(['delete:nyx-flash']);
    const e2 = ev('/import', { flash: 'deleted' });
    expect(((await (await import('../../src/lib/server/import-load.ts')).loadChoose(e2 as never)) as Any).cancelled).toBe(false);
    expect(e2.cookies.log).toEqual([]);
  });
});

describe('Choose: cancel a waiting import', () => {
  const act = async (fd: FormData) => (await import('../../src/lib/server/import-load.ts')).chooseActions.cancel(ev('/import', { fd }) as never) as Promise<Any>;
  it('DELETEs that import with the browser\'s Origin and says it was cancelled', async () => {
    const r = await act(form({ id: ID }));
    expect(state.calls).toEqual([{ method: 'DELETE', path: PATHS.importOne(ID), body: undefined, origin: 'http://localhost' }]);
    expect(r).toEqual({ screen: 'cancelled' });
  });
  it('an id that is not an import id never reaches the core', async () => {
    const r = await act(form({ id: '../x' }));
    expect(state.calls).toEqual([]);
    expect(r.data?.screen ?? r.screen).toBe('failed');
  });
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
  it('signed out ends it', async () => {
    const e = ev('/import', { fd: form({ id: ID }), signedIn: false });
    expect((await thrown(async () => (await import('../../src/lib/server/import-load.ts')).chooseActions.cancel(e as never)))?.signedOut).toBe(true);
  });
});

describe('Check: a previewed import', () => {
  const load = async (o: Parameters<typeof ev>[1] = {}) => (await import('../../src/lib/server/import-load.ts')).loadRun(ev(`/import/${ID}`, o) as never) as Promise<Any>;
  const items = (rows: unknown[], next: string | null = null) => ({ items: rows, next_cursor: next });
  const answers = (r: unknown = run(), over: Record<string, unknown> = {}) => (path: string) => {
    if (path === PATHS.importOne(ID)) return { import: r };
    if (path.includes('action=refused')) return over.refused ?? items([item('Keys.md', 'refused', { reason: 'secret', secret: [{ line: 3, kind: 'private key block' }] })]);
    if (path.includes('/items?')) return over.items ?? items([item('A.md'), item('B.md')], 'next-cursor_1');
    throw new CoreError('failed');
  };
  it('declares the run it depends on, asks for it and for the first kind that has notes, 50 at a time', async () => {
    state.get = answers();
    const e = ev(`/import/${ID}`);
    const r = (await (await import('../../src/lib/server/import-load.ts')).loadRun(e as never)) as Any;
    expect(e.depends).toHaveBeenCalledWith('import:run');
    expect(state.calls.map((c) => c.path)).toEqual([PATHS.importOne(ID), PATHS.importItems(ID, { action: 'new', cursor: null, limit: 50 }), PATHS.importItems(ID, { action: 'refused', cursor: null, limit: 500 })]);
    expect(r.run.state).toBe('previewed');
    expect(r.show).toBe('new');
    expect(r.items.map((i: Any) => i.path)).toEqual(['A.md', 'B.md']);
    expect(r.nextCursor).toBe('next-cursor_1');
    expect(r.held.map((i: Any) => i.path)).toEqual(['Keys.md']);
    expect(r.zone).toBe('UTC');
    expect(typeof r.now).toBe('string');
  });
  it('?show= picks the list and ?cursor= the page; nothing else is passed on', async () => {
    state.get = answers();
    await load({ search: '?show=changed&cursor=abc_-9&limit=500&x=1' });
    expect(state.calls[1]!.path).toBe(PATHS.importItems(ID, { action: 'changed', cursor: 'abc_-9', limit: 50 }));
    state.calls = [];
    await load({ search: '?show=nonsense&cursor=%3Cscript%3E' });
    expect(state.calls[1]!.path).toBe(PATHS.importItems(ID, { action: 'new', cursor: null, limit: 50 }));
  });
  it('the held-back list is not asked for twice when it is the list shown; none refused is no call', async () => {
    state.get = answers();
    await load({ search: '?show=refused' });
    expect(state.calls.filter((c) => c.path.includes('action=refused'))).toHaveLength(2 - 1);
    state.calls = [];
    state.get = answers(run({ counts: { files: 3, new: 3, changed: 0, same: 0, duplicate: 0, skipped: 0, refused: 0 } }));
    const r = await load();
    expect(state.calls.some((c) => c.path.includes('action=refused'))).toBe(false);
    expect(r.held).toEqual([]);
  });
  it('a cursor the core refuses is the first rows of the same list, not an error', async () => {
    state.get = (path) => {
      if (path.includes('cursor=')) throw new CoreError('bad_request');
      return answers()(path);
    };
    expect(await thrown(() => load({ search: '?show=new&cursor=stale' }))).toMatchObject({ status: 303, location: `/import/${ID}?show=new` });
  });
  it('more held-back files than the 500 read are counted, not hidden: it says how many more there are', async () => {
    state.get = answers(run({ counts: { files: 600, new: 0, changed: 0, same: 0, duplicate: 0, skipped: 0, refused: 600 } }), { refused: items([item('K.md', 'refused', { reason: 'secret', secret: [] })]), items: items([]) });
    const r = await load({ search: '?show=refused' });
    expect(r.heldMore).toBe(599);
    state.get = answers();
    expect((await load()).heldMore).toBe(0);
  });
  it('a run with nothing in it lists nothing and asks for no items', async () => {
    state.get = answers(run({ counts: { files: 0, new: 0, changed: 0, same: 0, duplicate: 0, skipped: 0, refused: 0 }, reasons: [], sections: [] }));
    const r = await load();
    expect(r.show).toBeNull();
    expect(r.items).toEqual([]);
    expect(state.calls.map((c) => c.path)).toEqual([PATHS.importOne(ID)]);
  });
  it('only a previewed run is read for its items: a done, committing, failed or cancelled one is not', async () => {
    for (const s of ['done', 'committing', 'failed', 'cancelled', 'expired']) {
      state.calls = [];
      state.get = answers(run({ state: s }));
      const r = await load();
      expect(state.calls.map((c) => c.path), s).toEqual([PATHS.importOne(ID)]);
      expect(r.run.state).toBe(s);
      expect(r.items).toEqual([]);
    }
  });
  it('not an import id: 404 and no call', async () => {
    const e = ev('/import/x', { params: { id: 'x' } });
    expect((await thrown(async () => (await import('../../src/lib/server/import-load.ts')).loadRun(e as never)))?.status).toBe(404);
    expect(state.calls).toEqual([]);
  });
  it('an import that is not there (or not theirs) is the same 404', async () => {
    state.get = () => {
      throw new CoreError('not_found');
    };
    expect((await thrown(() => load()))?.cause.kind).toBe('not_found');
  });
  it('signed out is sent to sign in', async () => {
    expect((await thrown(() => load({ signedIn: false })))?.signedOut).toBe(true);
  });
  it('a wrong shape is a failed screen', async () => {
    state.get = answers(run({ state: 'sometime' }));
    expect((await thrown(() => load()))?.cause.kind).toBe('failed');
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
    it('409 expired and 409 not_previewed each have their own screen', async () => {
      state.send = conflict('expired');
      expect((await call('commit')).data).toEqual({ screen: 'expired' });
      state.send = conflict('not_previewed');
      expect((await call('commit')).data).toEqual({ screen: 'moved' });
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
    it('409 (it is being written, or done) reloads the run; a failure says so', async () => {
      state.send = conflict('not_cancellable');
      expect((await call('cancel')).data).toEqual({ screen: 'moved' });
      state.send = () => {
        throw new CoreError('unreachable', undefined, true);
      };
      expect((await call('cancel')).data).toEqual({ screen: 'cancelFailed' });
    });
  });

  describe('release', () => {
    it('POSTs the chosen paths and says how many the core brought back (its own count, not the paths sent)', async () => {
      state.send = () => ({ import: run({ reasons: [{ reason: 'secret_blanked', count: 2 }] }) });
      const r = await call('release', form({ path: ['Wifi.md', 'Keys.md', 'Gone.md'] }));
      expect(state.calls).toEqual([{ method: 'POST', path: PATHS.importRelease(ID), body: { paths: ['Wifi.md', 'Keys.md', 'Gone.md'] }, origin: 'http://localhost' }]);
      expect(r).toEqual({ screen: 'released', n: 2 });
    });
    it('nothing chosen is said at once, with no call', async () => {
      expect((await call('release', form({}))).data).toEqual({ screen: 'noneChosen' });
      expect(state.calls).toEqual([]);
    });
    it('a path list over the core\'s 5,000, or paths that are not text, never go', async () => {
      const many = Array.from({ length: 5001 }, (_, i) => `f${i}.md`);
      expect((await call('release', form({ path: many }))).data).toEqual({ screen: 'noneChosen' });
      const fd = new FormData();
      fd.append('path', new File(['x'], 'a.md'));
      expect((await call('release', fd)).data).toEqual({ screen: 'noneChosen' });
      expect(state.calls).toEqual([]);
    });
    it('422 cannot_release names the paths that cannot come in', async () => {
      state.send = () => {
        throw new CoreError('invalid', { error: { code: 'cannot_release', paths: ['Deploy sk-….md'] } }, false);
      };
      expect((await call('release', form({ path: ['Deploy sk-….md'] }))).data).toEqual({ screen: 'cannot', paths: ['Deploy sk-….md'] });
    });
    it('409 expired, 409 not_previewed and any failure', async () => {
      state.send = conflict('expired');
      expect((await call('release', form({ path: ['a.md'] }))).data).toEqual({ screen: 'expired' });
      state.send = conflict('not_previewed');
      expect((await call('release', form({ path: ['a.md'] }))).data).toEqual({ screen: 'moved' });
      state.send = () => {
        throw new CoreError('failed', undefined, true);
      };
      expect((await call('release', form({ path: ['a.md'] }))).data).toEqual({ screen: 'releaseFailed' });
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
    it('a second undo is a 200 with already_undone: the same result, no error', async () => {
      state.send = () => ({ import: run({ state: 'done' }), undo: { archived: 6, restored: 2, kept_edited: 3, kept_ids: [] }, words: 'w', already_undone: true });
      expect(await call('undo')).toEqual({ screen: 'undone', archived: 6, restored: 2, words: 'w' });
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
  it('a bad id is a 404 and no call', async () => {
    const e = ev('/import/x', { fd: form({}), params: { id: 'x' } });
    expect((await thrown(async () => (await acts()).commit(e as never)))?.status).toBe(404);
    expect(state.calls).toEqual([]);
  });
});
