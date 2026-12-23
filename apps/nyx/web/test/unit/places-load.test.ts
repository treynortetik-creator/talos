// The My team and Company loads, the new-page load and its three actions, with the core stood in for: what is asked of it, and how each answer ends.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/lib/server/core.ts';
import { deviceKey } from '../../src/lib/server/devicekey.ts';
import { forgetTokens, issue } from '../../src/lib/server/formtoken.ts';
import { ME_STATES } from '../mock/fixtures.ts';
import { pagesAnswer, placeAnswer, proposalAnswer } from '../mock/places.ts';

const SECRET = 'x'.repeat(64);
const TEAM = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const state = vi.hoisted(() => ({ calls: [] as { method: string; path: string; body?: unknown; origin?: string | null }[], get: undefined as undefined | ((path: string) => unknown), send: undefined as undefined | (() => unknown) }));

vi.mock('../../src/lib/server/draft-secret.ts', () => ({ DRAFT_SECRET: 'x'.repeat(64) }));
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
        return state.send!();
      },
    }),
  };
});

/** The key the shell gives the browser for a person, and a good token of theirs for one of the two new-page forms. */
const keyOf = (shell: string): string => deviceKey(SECRET, (ME_STATES[shell] as { id: string }).id);
const tokenFor = (shell: string, kind: 'team' | 'company' = 'team'): string => issue(SECRET, keyOf(shell), `new-${kind}`);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const shellOf = (name: keyof typeof ME_STATES | string) => {
  const me = ME_STATES[name] as { teams: { id: string; role: string; name: string }[]; company: { id: string; name: string }; company_role: string; display_name: string };
  const t = me.teams[0];
  return { person: { name: me.display_name, first: me.display_name }, company: me.company.name, companyId: me.company.id, team: t?.name ?? '', teamId: t?.id ?? '', zone: 'UTC', zoneSet: true, reviewsWaiting: 0 };
};
const cookies = (value?: string) => {
  const deleted: string[] = [];
  return { get: (n: string) => (n === 'nyx-flash' ? value : undefined), delete: (n: string) => void deleted.push(n), set: (n: string, v: string) => void (deleted.push(`set:${n}=${v}`)), deleted };
};
const ev = (path: string, search = '', shell = 'atlas', signedIn = true, flash?: string) => ({
  url: new URL(`http://localhost${path}${search}`), locals: { session: signedIn ? { cookie: 't' } : null }, isDataRequest: false, cookies: cookies(flash), parent: async () => ({ shell: shellOf(shell), deviceKey: keyOf(shell) }),
});
const answers = (shell: string, lists = 'ok') => (path: string) => {
  const u = new URL(path, 'http://x');
  const m = /^\/api\/places\/([^/]+)(\/pages)?$/.exec(u.pathname);
  if (path === '/api/me') return clone(ME_STATES[shell]);
  const a = m![2] ? pagesAnswer(m![1]!, u.searchParams, shell, lists) : placeAnswer(m![1]!, shell, lists);
  if (a.status !== 200) throw new CoreError(a.status === 404 ? 'not_found' : a.status === 503 ? 'unreachable' : 'failed');
  return clone(a.body);
};

beforeEach(() => {
  forgetTokens();
  state.calls = [];
  state.get = answers('atlas');
  state.send = () => clone(proposalAnswer(JSON.stringify({ new_page: { place: 'team', team_id: TEAM }, changes: { title: 'T', body: 'B' }, reason: 'R', source: { text: 'S', date: '2026-12-07' }, approve_now: true }), 'http://localhost:44942', { PUBLIC: 'http://localhost:44942', write: 'ok', shell: 'atlas', pages: {}, writes: [] }).body);
});

const load = async (kind: 'team' | 'company', search = '', shell = 'atlas', signedIn = true, flash?: string) => {
  const mod = kind === 'team' ? await import('../../src/routes/(app)/team/+page.server.ts') : await import('../../src/routes/(app)/company/+page.server.ts');
  return (mod.load as unknown as (e: unknown) => Promise<Record<string, any>>)(ev(`/${kind}`, search, shell, signedIn, flash)); // eslint-disable-line @typescript-eslint/no-explicit-any
};

describe('how many times the core is asked, per view', () => {
  it('a read that fails after the first keeps the rows already read, says the list is not all, and is no error page', async () => {
    const real = answers('atlas', 'big');
    state.get = (path) => {
      if (path.includes('/pages') && path.includes('cursor=')) throw new CoreError('unreachable');
      return real(path);
    };
    const r = await load('team');
    expect(r.view.capped).toBe(true);
    expect(r.view.sections.map((s: { name: string }) => s.name)).toEqual(['Alpha', 'Beta']);
    const other = await load('team', '?other=1');
    expect(other.view.capped).toBe(true);
    expect(other.view.sections).toEqual([]);
  });
});

describe('long lists are read through, so every page can be reached', () => {
  const calls = () => state.calls.map((c) => decodeURIComponent(c.path.replace(`/api/places/${TEAM}`, '')));
  it('a hundred and fifty pages: the list is read by the core\'s cursor, and every section has its rows, the pages with no section too', async () => {
    state.get = answers('atlas', 'big');
    const r = await load('team');
    expect(calls()[0]).toBe('');
    expect(calls()).toHaveLength(3); // the place, the first hundred, the rest
    expect(calls()[2]).toMatch(/^\/pages\?cursor=.+&limit=100$/);
    expect(r.view.sections.map((s: { name: string; rows: unknown[]; seeAll: { label: string } | null }) => [s.name, s.rows.length, s.seeAll?.label])).toEqual([
      ['Alpha', 5, 'See all 60'], ['Beta', 5, 'See all 60'], ['Other pages', 5, 'See all 30'],
    ]);
    expect(r.view.capped).toBe(false);
  });
});

const WORDS = { title: ' Snow days ', one_line: 'What to say.', body: 'Call back by noon.', source_text: 'Depot meeting', source_date: '2026-12-07', section: '' };
const post = async (kind: 'team' | 'company', action: 'publish' | 'ask' | 'suggest', given: Record<string, string> = WORDS, extra: { signedIn?: boolean; shell?: string; origin?: string; token?: string | null } = {}) => {
  // every form comes with a good token of the person's own, unless the test says otherwise (`token: null` is none)
  const fields = { ...given, ...('token' in given || extra.token === null ? {} : { token: extra.token ?? tokenFor(extra.shell ?? 'atlas', kind) }) };
  const mod = kind === 'team' ? await import('../../src/routes/(app)/team/new/+page.server.ts') : await import('../../src/routes/(app)/company/new/+page.server.ts');
  const c = cookies();
  const e = { ...ev(`/${kind}/new`, '', extra.shell ?? 'atlas', extra.signedIn ?? true), cookies: c, request: { formData: async () => new Map(Object.entries(fields)), headers: new Headers({ origin: extra.origin ?? 'http://localhost:44942' }) } };
  const r: any = await (mod.actions[action] as unknown as (e: unknown) => Promise<unknown>)(e).catch((x: unknown) => x); // eslint-disable-line @typescript-eslint/no-explicit-any
  return { r, cookies: c };
};

describe('the new-page actions', () => {
  it('publish: asks the core for the team\'s id as it says it now, sends the proposal with approve_now and the browser\'s own Origin, and opens the page', async () => {
    const { r } = await post('team', 'publish');
    expect(r).toMatchObject({ status: 303 });
    expect(r.location).toMatch(/^\/page\/00000000-0000-4000-8000-0000000001\d\d$/);
    expect(state.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/me', 'POST /api/proposals']);
    expect(state.calls[1]).toMatchObject({ origin: 'http://localhost:44942', body: { new_page: { place: 'team', team_id: TEAM }, approve_now: true, changes: { title: 'Snow days' } } });
  });
  it('ask and suggest: the same call without approve_now, then the list with the note left for it', async () => {
    state.send = () => ({ proposal: { reviewer: { id: 'x', display_name: 'Alex Example', is_me: false } }, merged: null });
    for (const action of ['ask', 'suggest'] as const) {
      state.calls = [];
      const { r, cookies: c } = await post('team', action);
      expect(r).toMatchObject({ status: 303, location: '/team' });
      expect(c.deleted).toEqual(['set:nyx-flash=sent:Alex Example']);
      expect(state.calls[1]!.body).not.toHaveProperty('approve_now');
    }
  });
  it('a publish whose answer cannot be read is not made twice: the list, with a note', async () => {
    state.send = () => ({ nonsense: true });
    const { r, cookies: c } = await post('team', 'publish');
    expect(r).toMatchObject({ status: 303, location: '/team' });
    expect(c.deleted).toEqual(['set:nyx-flash=sent']);
    expect(state.calls.filter((x) => x.method === 'POST')).toHaveLength(1);
  });
  it.each([
    // [kind, may it have been sent, status, screen]: "refused" and "couldn't be reached" only when they are true
    ['not_allowed', false, 403, 'refused'], ['failed', false, 403, 'refused'], ['unreachable', false, 503, 'failed'], ['signed_out', false, 401, 'signedout'],
    ['unreachable', true, 503, 'unsure'], ['failed', true, 503, 'unsure'], ['conflict', true, 403, 'refused'],
  ] as const)('a core that says %s (may have been sent: %s): %i %s, the words kept, and the action pressed', async (kind, sent, status, screen) => {
    state.send = () => {
      throw new CoreError(kind, undefined, sent);
    };
    const { r } = await post('team', 'ask');
    expect(r).toMatchObject({ status, data: { screen, mode: 'ask', values: { body: 'Call back by noon.' } } });
    expect(r.data.token).toMatch(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/);
  });
  it('a token used before is never a redirect: it says the first may have been sent, keeps the words, sends nothing, and gives a new token', async () => {
    const token = tokenFor('atlas');
    const first = await post('team', 'publish', { ...WORDS, token });
    expect(first.r).toMatchObject({ status: 303 });
    const again = await post('team', 'publish', { ...WORDS, token });
    expect(again.r).toMatchObject({ status: 503, data: { screen: 'unsure', mode: 'publish', values: { title: ' Snow days ' } } });
    expect(again.r.data.token).not.toBe(token);
    expect(state.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(again.cookies.deleted).toEqual([]);
  });
  it('the first post failed and a second of the same form came: the second says "may have been sent" too, and sends nothing', async () => {
    const token = tokenFor('atlas');
    state.send = () => {
      throw new CoreError('failed', undefined, true);
    };
    expect((await post('team', 'publish', { ...WORDS, token })).r).toMatchObject({ status: 503, data: { screen: 'unsure' } });
    expect((await post('team', 'publish', { ...WORDS, token })).r).toMatchObject({ status: 503, data: { screen: 'unsure' } });
    expect(state.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
  it('no token, a made-up one, another person\'s, another form\'s: refused ("Nyx refused it"), nothing sent, a good token given back', async () => {
    for (const extra of [{ token: null }, { token: 'nope' }, { token: tokenFor('atlasmember') }, { token: tokenFor('atlas', 'company') }]) {
      const r = (await post('team', 'publish', WORDS, extra)).r;
      expect(r, JSON.stringify(extra)).toMatchObject({ status: 403, data: { screen: 'refused', values: { title: ' Snow days ' } } });
      expect(r.data.token).toMatch(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/);
    }
    expect(state.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
});
