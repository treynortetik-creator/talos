// The graph screen's load, with the core stood in for: what is asked of it, and how each answer of the real route ends (busy, slow, too big, a team that is not yours, signed out).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/lib/server/core.ts';
import { graphAnswer } from '../mock/graph.ts';

const state = vi.hoisted(() => ({ calls: [] as string[], get: undefined as undefined | ((path: string) => unknown) }));

vi.mock('../../src/lib/server/load.ts', async () => {
  const { CoreError: Err } = await import('../../src/lib/server/core.ts');
  const { ShapeError: Shape } = await import('../../src/lib/server/validate.ts');
  return {
    requireSession: (e: { locals: { session: unknown } }) => {
      if (!e.locals.session) throw Object.assign(new Error('to sign in'), { signedOut: true });
      return e.locals.session;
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
        state.calls.push(path);
        return state.get!(path);
      },
    }),
  };
});
const { loadGraph } = await import('../../src/lib/server/graph-load.ts');

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const ev = (search = '', signedIn = true) => ({
  url: new URL(`http://localhost/explore/graph${search}`), locals: { session: signedIn ? { cookie: 't' } : null }, isDataRequest: false,
});
const thrown = async (f: () => Promise<unknown>): Promise<any> => f().then(() => null, (e: unknown) => e); // eslint-disable-line @typescript-eslint/no-explicit-any
/** The core as the mock answers it: a 200 is its body; any other status is the CoreError the client makes of it. */
const core = (graph = 'ok', shell = 'atlas') => (path: string) => {
  const u = new URL(path, 'http://x');
  const a = graphAnswer(u.searchParams, graph, shell);
  if (a.status === 200) return clone(a.body);
  const err = (a.body as { error: { code: string } }).error.code;
  const kind = { 404: 'not_found', 429: 'busy', 503: 'unreachable', 422: 'invalid', 400: 'bad_request' }[a.status] as ConstructorParameters<typeof CoreError>[0];
  const wait = a.headers['retry-after'];
  throw new CoreError(kind, a.status === 422 || a.status === 503 ? { error: { code: err, ...(a.body as { error: object }).error } } : undefined, false, false, wait === undefined ? undefined : Number(wait));
};
const sleeps: number[] = [];
const sleep = async (ms: number) => void sleeps.push(ms);
beforeEach(() => {
  state.calls = [];
  sleeps.length = 0;
  state.get = core();
});

describe('the graph load', () => {
  it('asks the core for the graph once, with no parameters for every place, and gives back what it read', async () => {
    const r = await loadGraph(ev(), sleep);
    expect(state.calls).toEqual(['/api/graph']);
    expect(r.screen).toBe('graph');
    if (r.screen === 'graph') {
      expect(r.data.nodes).toHaveLength(15);
    }
  });
  it('asks about one place when the address names one, and about every place when it names something else', async () => {
    await loadGraph(ev('?place=mine'), sleep);
    await loadGraph(ev('?place=company'), sleep);
    await loadGraph(ev('?place=team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01'), sleep);
    await loadGraph(ev('?place=nonsense%0d%0a'), sleep);
    expect(state.calls.map((c) => decodeURIComponent(c))).toEqual(['/api/graph?place=mine', '/api/graph?place=company', '/api/graph?place=team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', '/api/graph']);
  });
  it('says the graph is empty with no pages', async () => {
    state.get = core('empty');
    const r = await loadGraph(ev(), sleep);
    expect(r.screen === 'graph' && r.data.nodes.length).toBe(0);
  });
  it('waits as long as the core says (here 2 seconds) and asks again, once, when the core is busy', async () => {
    let n = 0;
    state.get = (path) => {
      n += 1;
      if (n === 1) throw new CoreError('busy', undefined, false, false, 2);
      return core()(path);
    };
    const r = await loadGraph(ev(), sleep);
    expect(r.screen).toBe('graph');
    expect(state.calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });
  it('waits at most five seconds, and two when the core says nothing', async () => {
    let n = 0;
    state.get = (path) => {
      n += 1;
      if (n <= 2) throw new CoreError('busy', undefined, false, false, n === 1 ? 60 : undefined);
      return core()(path);
    };
    await loadGraph(ev(), sleep); // 60 -> 5 s, then the answer
    expect(sleeps).toEqual([5000]);
    n = 0;
    state.calls = [];
    sleeps.length = 0;
    state.get = (path) => {
      n += 1;
      if (n === 1) throw new CoreError('busy');
      return core()(path);
    };
    await loadGraph(ev(), sleep);
    expect(sleeps).toEqual([2000]);
  });
  it('is the busy screen, with no third ask, when it is still busy after the one more try', async () => {
    state.get = core('busy');
    const r = await loadGraph(ev(), sleep);
    expect(r).toEqual({ screen: 'busy' });
    expect(state.calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });
  it('is the slow screen for a 503 that says graph_slow, with no automatic ask again', async () => {
    state.get = core('slow');
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'slow' });
    expect(state.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
  it('is the shell\'s 503 for a core that is down (a 503 that is not a slow graph)', async () => {
    state.get = core('down');
    expect((await thrown(() => loadGraph(ev(), sleep))).cause).toMatchObject({ kind: 'unreachable' });
  });
  it('is the too big screen for a 422 that says too_large, and the failed screen for any other 422 or a 400', async () => {
    state.get = core('toolarge');
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'toolarge' });
    state.get = () => { throw new CoreError('invalid', { error: { code: 'validation_failed' } }); };
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'failed' });
    state.get = () => { throw new CoreError('invalid'); };
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'failed' });
    state.get = () => { throw new CoreError('bad_request'); };
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'failed' });
  });
  it('is the failed screen for an answer that is not the graph, and for a core that fails', async () => {
    state.get = core('garbled');
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'failed' });
    state.get = () => { throw new CoreError('failed'); };
    expect(await loadGraph(ev(), sleep)).toEqual({ screen: 'failed' });
  });
  it('is the 404 for a team that is not the person\'s (the shell\'s "not here"), and for a place the person may not see', async () => {
    state.get = core('ok');
    const e = await thrown(() => loadGraph(ev('?place=team:11111111-aaaa-4aaa-8aaa-000000000090'), sleep));
    expect(e.cause).toMatchObject({ kind: 'not_found' });
    state.get = () => { throw new CoreError('not_allowed'); };
    expect((await thrown(() => loadGraph(ev(), sleep))).cause).toMatchObject({ kind: 'not_allowed' });
  });
  it('is sign-in when signed out, before the core is asked, and when the core says so', async () => {
    expect((await thrown(() => loadGraph(ev('', false), sleep))).signedOut).toBe(true);
    expect(state.calls).toEqual([]);
    state.get = () => { throw new CoreError('signed_out'); };
    expect((await thrown(() => loadGraph(ev(), sleep))).cause).toMatchObject({ kind: 'signed_out' });
  });
  it('gives the page no answer of the core\'s own: only the pages and links as read (the list is made from them in the page)', async () => {
    const r = await loadGraph(ev(), sleep);
    expect(Object.keys(r).sort()).toEqual(['data', 'place', 'screen']);
  });
});
