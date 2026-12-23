// The Search load and its one action, with the core stood in for: what is asked of it, and how each answer ends.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/lib/server/core.ts';
import { P, PAGES } from '../mock/fixtures.ts';
import { RAW_SEARCH } from '../mock/search.ts';

const state = vi.hoisted(() => ({ calls: [] as { method: string; path: string; body?: unknown; origin?: string | null }[], get: undefined as undefined | (() => unknown), q: 'returning shelving', send: undefined as undefined | (() => unknown) }));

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
        return state.get!();
      },
      send: async (method: string, path: string, body: unknown, origin: string | null) => {
        state.calls.push({ method, path, body, origin });
        return state.send!();
      },
    }),
  };
});

const ev = (search: string, signedIn = true, extra: object = {}) => ({ url: new URL(`http://localhost/search${search}`), locals: { session: signedIn ? { cookie: 't' } : null }, isDataRequest: false, ...extra });
const run = async (search: string, signedIn = true) => {
  const { load } = await import('../../src/routes/(app)/search/+page.server.ts');
  return (load as unknown as (e: unknown) => Promise<Record<string, any>>)(ev(search, signedIn)); // eslint-disable-line @typescript-eslint/no-explicit-any
};
const form = (fields: Record<string, string>, origin = 'http://localhost:44942') =>
  ev('?/start&q=x', true, { request: { formData: async () => new Map(Object.entries(fields)), headers: new Headers({ origin }) } });
const start = async (fields: Record<string, string>) => {
  const { actions } = await import('../../src/routes/(app)/search/+page.server.ts');
  return (actions.start as unknown as (e: unknown) => Promise<unknown>)(form(fields));
};
const thrown = async (f: () => Promise<unknown>): Promise<any> => f().then(() => null, (e: unknown) => e); // eslint-disable-line @typescript-eslint/no-explicit-any

beforeEach(() => {
  state.calls = [];
  state.q = 'returning shelving';
  state.get = () => JSON.parse(JSON.stringify(RAW_SEARCH(state.q, null)));
  state.send = () => ({ page: { ...(JSON.parse(JSON.stringify(PAGES[P(6)])) as object), id: P(7) }, saved_at: '2026-12-08T01:41:00Z' });
});

describe('the Search load', () => {
  it('asks the core for the trimmed words, and only the place, the words and the cursor', async () => {
    const r = await run('?q=%20returning%20shelving%20&place=team&cursor=abc_-&limit=500&x=1');
    expect(state.calls).toEqual([{ method: 'GET', path: '/api/search?q=returning+shelving&place=team&cursor=abc_-' }]);
    expect(r).toMatchObject({ screen: 'results', q: 'returning shelving', place: 'team' });
    expect(r.view.hits).toHaveLength(3);
  });
  it('a cursor the core refuses (400: out of date, or for other words) is the first page of the same search, not an error', async () => {
    state.get = () => {
      throw new CoreError('bad_request');
    };
    expect(await thrown(() => run('?q=rota&place=mine&cursor=abc&from=25'))).toMatchObject({ status: 303, location: '/search?q=rota&place=mine' });
  });
  it('signed out (no session, or the core says so) is sent to sign in; the core is not asked without a session', async () => {
    expect((await thrown(() => run('?q=x', false)))?.signedOut).toBe(true);
    expect(state.calls).toEqual([]);
    state.get = () => {
      throw new CoreError('signed_out');
    };
    expect((await thrown(() => run('?q=x')))?.cause.kind).toBe('signed_out');
  });
});

describe('Start a page in Mine', () => {
  it('an answer we cannot read still made the page: back to Mine, and no second page', async () => {
    state.send = () => ({ nonsense: true });
    expect(await thrown(() => start({ q: 'x' }))).toMatchObject({ status: 303, location: '/' });
    expect(state.calls).toHaveLength(1);
  });
});
