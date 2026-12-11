// The Explore tree's load, with the core stood in for: what is asked of it, and how each answer ends.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/lib/server/core.ts';
import { ME_STATES } from '../mock/fixtures.ts';
import { pagesAnswer } from '../mock/places.ts';

const TEAM = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const COMPANY = '00000000-0000-0000-0000-00000000c0c0';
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
const { loadExplore, exploreAllowed } = await import('../../src/lib/server/explore-load.ts');

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const shellOf = (name: string) => {
  const me = ME_STATES[name] as { teams: { id: string; name: string }[]; company: { id: string; name: string } };
  const t = me.teams[0];
  return { person: { name: 'Ana', first: 'Ana' }, company: me.company.name, companyId: me.company.id, team: t?.name ?? '', teamId: t?.id ?? '', zone: 'UTC', zoneSet: true, reviewsWaiting: 0 };
};
const ev = (search = '', shell = 'atlas', signedIn = true) => ({
  url: new URL(`http://localhost/explore${search}`), locals: { session: signedIn ? { cookie: 't' } : null }, isDataRequest: false, cookies: { get: () => undefined, delete: () => {} }, parent: async () => ({ shell: shellOf(shell) }),
});
const thrown = async (f: () => Promise<unknown>): Promise<any> => f().then(() => null, (e: unknown) => e); // eslint-disable-line @typescript-eslint/no-explicit-any
const answers = (lists = 'ok') => (path: string) => {
  const u = new URL(path, 'http://x');
  const m = /^\/api\/places\/([^/]+)\/pages$/.exec(u.pathname)!;
  const a = pagesAnswer(decodeURIComponent(m[1]!), u.searchParams, 'atlas', lists);
  if (a.status !== 200) throw new CoreError(a.status === 404 ? 'not_found' : a.status === 503 ? 'unreachable' : 'failed');
  return clone(a.body);
};

beforeEach(() => {
  state.calls = [];
  state.get = answers();
});

describe('the Explore tree load', () => {
  it('asks for the pages of Mine, My team and the Company, each by its own id, and for nothing else', async () => {
    const r = await loadExplore(ev());
    expect(r.view.places.map((p) => p.key)).toEqual(['mine', 'team', 'company']);
    const places = new Set(state.calls.map((c) => new URL(c, 'http://x').pathname));
    expect(places).toEqual(new Set(['/api/places/mine/pages', `/api/places/${TEAM}/pages`, `/api/places/${COMPANY}/pages`]));
    expect(state.calls.every((c) => c.includes('limit='))).toBe(true);
  });
  it('sends the filter words to the core, for every place', async () => {
    await loadExplore(ev('?q=refund'));
    for (const c of state.calls) expect(new URL(c, 'http://x').searchParams.get('q')).toBe('refund');
  });
  it('reads one place only for "See all" of a section there, and that section by name', async () => {
    const r = await loadExplore(ev(`?place=team&section=${encodeURIComponent('Returns and refunds')}`));
    expect(r.view.places.map((p) => p.key)).toEqual(['team']);
    expect(state.calls.map((c) => new URL(c, 'http://x').pathname)).toEqual([`/api/places/${TEAM}/pages`]);
    expect(new URL(state.calls[0]!, 'http://x').searchParams.get('section')).toBe('Returns and refunds');
  });
  it('leaves the team out for a person in no team, and does not ask for it', async () => {
    const r = await loadExplore(ev('', 'noteam'));
    expect(r.view.places.map((p) => p.key)).toEqual(['mine', 'company']);
    expect(state.calls.some((c) => c.includes(TEAM))).toBe(false);
  });
  it('is a 404 to ask for the team place when there is none', async () => {
    const e = await thrown(() => loadExplore(ev('?place=team', 'noteam')));
    expect(e.cause).toMatchObject({ kind: 'not_found' });
  });
  it('is the first rows again when the core refuses a cursor', async () => {
    state.get = (path) => {
      if (new URL(path, 'http://x').searchParams.has('cursor')) throw new CoreError('bad_request');
      return answers()(path);
    };
    const e = await thrown(() => loadExplore(ev('?place=team&section=Phones&cursor=abc')));
    expect(e).toMatchObject({ status: 303, location: '/explore?place=team&section=Phones' });
  });
  it('ends as the core\'s failure when one place cannot be read, and as a sign-in when signed out', async () => {
    state.get = (path) => (path.includes(TEAM) ? answers('down')(path) : answers()(path));
    expect((await thrown(() => loadExplore(ev()))).cause).toMatchObject({ kind: 'unreachable' });
    expect((await thrown(() => loadExplore(ev('', 'atlas', false)))).signedOut).toBe(true);
    state.get = () => ({ items: 'none' });
    expect((await thrown(() => loadExplore(ev()))).cause).toMatchObject({ kind: 'failed' });
  });
});

describe('the Explore switch', () => {
  it('lets the screens through when on, and is the shell\'s 404 when off', async () => {
    expect(() => exploreAllowed(true)).not.toThrow();
    expect(await thrown(async () => exploreAllowed(false))).toMatchObject({ status: 404 });
  });
});
