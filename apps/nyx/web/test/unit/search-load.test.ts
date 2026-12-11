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
  it('with no words, or only spaces, there is no request at all', async () => {
    expect(await run('')).toEqual({ q: '', place: null, screen: 'idle' });
    expect(await run('?q=%20%20&place=team')).toEqual({ q: '', place: 'team', screen: 'idle' });
    expect(state.calls).toEqual([]);
  });
  it('more than 200 characters is a field error and no request', async () => {
    const r = await run(`?q=${'a'.repeat(201)}`);
    expect(r).toMatchObject({ screen: 'invalid', fieldError: 'too_long' });
    expect(state.calls).toEqual([]);
  });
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
  it('a 400 with no cursor sent is not ours to hide: it is a failure', async () => {
    state.get = () => {
      throw new CoreError('bad_request');
    };
    expect((await thrown(() => run('?q=rota')))?.cause.kind).toBe('bad_request');
  });
  it('a page of results that has no items (the list shrank) is the first page of the same search', async () => {
    state.get = () => ({ ...(JSON.parse(JSON.stringify(RAW_SEARCH('rota', null))) as object), items: [], next_cursor: null });
    expect(await thrown(() => run('?q=rota&cursor=abc&from=25'))).toMatchObject({ status: 303, location: '/search?q=rota' });
    // the first page with no items is the none screen, not a redirect
    expect(await run('?q=rota')).toMatchObject({ screen: 'results' });
  });
  it('where a page starts is passed on to the view (and never to the core)', async () => {
    state.q = 'rota';
    const r = await run('?q=rota&cursor=abc&from=25');
    expect(state.calls[0]?.path).toBe('/api/search?q=rota&cursor=abc');
    expect(r.view.range).toBe('26\u201350 of 90');
  });
  it('a place that is not one is ignored; so is a cursor that is not a cursor', async () => {
    await run('?q=x&place=moon&cursor=a%20b');
    expect(state.calls[0]?.path).toBe('/api/search?q=x');
  });
  it('the core\'s 422 on the words is a field error, with the core\'s own words left out', async () => {
    state.get = () => {
      throw new CoreError('invalid', { error: { code: 'validation_failed', message: 'secret', fields: [{ field: 'q', code: 'too_long', message: 'secret' }] } });
    };
    const r = await run('?q=x');
    expect(r).toEqual({ q: 'x', place: null, screen: 'invalid', fieldError: 'too_long' });
  });
  it('a wrong shape from the core ends as a failed screen, not a crash', async () => {
    state.get = () => ({ q: 'x', counts: 'many' });
    const e = await thrown(() => run('?q=x'));
    expect(e?.cause).toBeInstanceOf(CoreError);
    expect(e.cause.kind).toBe('failed');
  });
  it('signed out (no session, or the core says so) is sent to sign in; the core is not asked without a session', async () => {
    expect((await thrown(() => run('?q=x', false)))?.signedOut).toBe(true);
    expect(state.calls).toEqual([]);
    state.get = () => {
      throw new CoreError('signed_out');
    };
    expect((await thrown(() => run('?q=x')))?.cause.kind).toBe('signed_out');
  });
  it('an unreachable core is failWith\'s to word', async () => {
    state.get = () => {
      throw new CoreError('unreachable');
    };
    expect((await thrown(() => run('?q=x')))?.cause.kind).toBe('unreachable');
  });
});

describe('Start a page in Mine', () => {
  it('makes the page from the words and the browser\'s own Origin, then goes to its editor', async () => {
    const r = await thrown(() => start({ q: '  visitor parking passes ' }));
    expect(r).toMatchObject({ status: 303, location: `/page/${P(7)}/edit` });
    expect(state.calls).toEqual([{ method: 'POST', path: '/api/pages', body: { title: 'visitor parking passes', one_line: 'visitor parking passes', body: 'visitor parking passes\n' }, origin: 'http://localhost:44942' }]);
  });
  it('an answer we cannot read still made the page: back to Mine, and no second page', async () => {
    state.send = () => ({ nonsense: true });
    expect(await thrown(() => start({ q: 'x' }))).toMatchObject({ status: 303, location: '/' });
    expect(state.calls).toHaveLength(1);
  });
  it('no words, or too many, is a field error and no request', async () => {
    expect(await start({ q: '   ' })).toMatchObject({ status: 422, data: { screen: 'startInvalid', message: 'Add a title.' } });
    expect(await start({ q: 'a'.repeat(201) })).toMatchObject({ status: 422, data: { screen: 'startInvalid', message: 'Use at most 200 characters.' } });
    expect(await start({})).toMatchObject({ status: 422 });
    expect(state.calls).toEqual([]);
  });
  it('a 422 from the core shows its field errors, in our words', async () => {
    state.send = () => {
      throw new CoreError('invalid', { error: { code: 'validation_failed', message: 'secret', fields: [{ field: 'one_line', code: 'too_long', message: 'secret' }] } });
    };
    expect(await start({ q: 'x' })).toMatchObject({ status: 422, data: { screen: 'startInvalid', message: 'Use at most 500 characters.' } });
  });
  it('words that cannot be a title (over 200 units, or with a line break) make nothing', async () => {
    expect(await start({ q: '\u{1F600}'.repeat(101) })).toMatchObject({ status: 422, data: { screen: 'startInvalid', message: 'Use at most 200 characters.' } });
    expect(await start({ q: 'one\ntwo' })).toMatchObject({ status: 422, data: { screen: 'startInvalid' } });
    expect(state.calls).toEqual([]);
  });
  it('a refusal or a failure makes nothing and says so; signed out goes to sign in', async () => {
    state.send = () => {
      throw new CoreError('not_allowed');
    };
    expect(await start({ q: 'x' })).toMatchObject({ status: 403, data: { screen: 'startFailed' } });
    state.send = () => {
      throw new CoreError('unreachable');
    };
    expect(await start({ q: 'x' })).toMatchObject({ status: 503, data: { screen: 'startFailed' } });
    state.send = () => {
      throw new CoreError('signed_out');
    };
    expect((await thrown(() => start({ q: 'x' })))?.signedOut).toBe(true);
  });
});
