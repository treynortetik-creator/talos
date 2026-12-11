// The My team and Company loads, the new-page load and its three actions, with the core stood in for: what is asked of it, and how each answer ends.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/lib/server/core.ts';
import { deviceKey } from '../../src/lib/server/devicekey.ts';
import { forgetTokens, issue } from '../../src/lib/server/formtoken.ts';
import { ME_STATES } from '../mock/fixtures.ts';
import { pagesAnswer, placeAnswer, proposalAnswer } from '../mock/places.ts';

const SECRET = 'x'.repeat(64);
const TEAM = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const COMPANY = '00000000-0000-0000-0000-00000000c0c0';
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
const thrown = async (f: () => Promise<unknown>): Promise<any> => f().then(() => null, (e: unknown) => e); // eslint-disable-line @typescript-eslint/no-explicit-any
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

describe('the My team load', () => {
  it('asks the core for the place, then its pages, for the person\'s own team, and nothing else', async () => {
    const r = await load('team');
    expect(state.calls.map((c) => c.path)).toEqual([`/api/places/${TEAM}`, `/api/places/${TEAM}/pages?limit=100`]);
    expect(r).toMatchObject({ screen: 'list', kind: 'team', q: '', filter: 'all', section: null, sent: null });
    expect(r.view.sections.map((s: { name: string }) => s.name)).toEqual(['Phones', 'Returns and refunds', 'Other pages']);
  });
  it('passes on the words, the filter, the section and the cursor, and nothing the person adds', async () => {
    // (a stand-in that takes any cursor: the real core's own cursors are the mock's business)
    state.get = (path) => answers('atlas')(path.replace(/&cursor=[^&]*/, ''));
    await load('team', '?q=%20refund%20&show=yours&section=Phones&cursor=abc_-&limit=5&x=1&owner=someone');
    expect(state.calls[1]!.path).toBe(`/api/places/${TEAM}/pages?q=refund&owner=me&section=Phones&cursor=abc_-&limit=100`);
    await load('team', '?show=due');
    expect(state.calls.at(-1)!.path).toBe(`/api/places/${TEAM}/pages?review=due&limit=100`);
  });
  it('Company asks for the company\'s id, from the shell', async () => {
    state.get = answers('atlas');
    await load('company');
    expect(state.calls.map((c) => c.path)).toEqual([`/api/places/${COMPANY}`, `/api/places/${COMPANY}/pages?limit=100`]);
  });
  it('a person in no team has no team list and the core is not asked; the company still lists', async () => {
    expect(await load('team', '', 'noteam')).toEqual({ screen: 'noteam', kind: 'team' });
    expect(state.calls).toEqual([]);
    state.get = answers('noteam');
    expect((await load('company', '', 'noteam')).screen).toBe('list');
  });
  it('the note after a send is said once, and only for a note the server left; other notes are left for their own pages', async () => {
    const ev1 = ev('/team', '', 'atlas', true, 'sent:Alex Example');
    const { load: l } = await import('../../src/routes/(app)/team/+page.server.ts');
    const r = await (l as unknown as (e: unknown) => Promise<Record<string, any>>)(ev1); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(r.sent).toBe('Sent to Alex Example. The page shows up in My team when it is approved.');
    expect(ev1.cookies.deleted).toEqual(['nyx-flash']);
    const ev2 = ev('/team', '', 'atlas', true, 'deleted');
    expect(((await (l as unknown as (e: unknown) => Promise<Record<string, any>>)(ev2)).sent)).toBeNull(); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(ev2.cookies.deleted).toEqual([]);
  });
  it('a cursor the core refuses (400: it runs out) is the first rows of the same section, not an error', async () => {
    state.get = (path) => {
      if (path.includes('/pages')) throw new CoreError('bad_request');
      return answers('atlas')(path);
    };
    expect(await thrown(() => load('team', '?section=Phones&cursor=abc'))).toMatchObject({ status: 303, location: '/team?section=Phones' });
    expect((await thrown(() => load('team', '')))?.cause.kind).toBe('bad_request');
  });
  it.each([['not_found'], ['unreachable'], ['signed_out'], ['failed']] as const)('a core that says %s is failWith\'s to word', async (kind) => {
    state.get = () => {
      throw new CoreError(kind);
    };
    expect((await thrown(() => load('team')))?.cause.kind).toBe(kind);
  });
  it('a wrong shape from the core ends as a failed screen, not a crash', async () => {
    state.get = answers('atlas', 'bad');
    const e = await thrown(() => load('team'));
    expect(e?.cause).toBeInstanceOf(CoreError);
    expect(e.cause.kind).toBe('failed');
  });
  it('signed out is sent to sign in, and the core is not asked without a session', async () => {
    expect((await thrown(() => load('team', '', 'atlas', false)))?.signedOut).toBe(true);
    expect(state.calls).toEqual([]);
  });
});

describe('how many times the core is asked, per view', () => {
  const count = async (kind: 'team' | 'company', search: string, lists = 'ok', shell = 'atlas') => {
    state.calls = [];
    state.get = answers(shell, lists);
    await load(kind, search, shell);
    return state.calls.length;
  };
  it('a list that fits in one read is the place and one read of its pages: two calls, whatever the words or the filter', async () => {
    expect(await count('team', '')).toBe(2);
    expect(await count('team', '?q=refund&show=yours')).toBe(2);
    expect(await count('company', '')).toBe(2);
    expect(await count('team', '', 'long')).toBe(2);
    expect(await count('team', '', 'empty')).toBe(2);
    expect(await count('team', '?section=Phones')).toBe(2);
  });
  it('150 pages: the place, the first hundred, and one more read to find the pages with no section (Alpha and Beta were shown enough)', async () => {
    expect(await count('team', '', 'big')).toBe(3);
  });
  it('See all of a section is its first hundred, and of the pages with no section the read goes on to the end', async () => {
    expect(await count('team', '?section=Huge', 'huge')).toBe(2);
    expect(await count('team', '?other=1', 'big')).toBe(3);
  });
  it('sections the one read did not show enough of are asked for by name, five rows each, never more than four at a time', async () => {
    // a stand-in: the first hundred rows are all in S0, and nine more sections have seven pages each
    const names = Array.from({ length: 10 }, (_, i) => `S${i}`);
    const row = (section: string, i: number) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'page', title: `${section} ${i}`, one_line: 'x', section, owner: null, checked_date: '2026-11-20', review: null });
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const real = answers('atlas');
    state.get = async (path: string) => {
      if (!path.includes('/pages')) return real(path);
      const u = new URL(path, 'http://x');
      const section = u.searchParams.get('section');
      inFlight += 1;
      most = Math.max(most, inFlight);
      asked.push(`${section}:${u.searchParams.get('limit')}`);
      await new Promise((ok) => setTimeout(ok, 5));
      inFlight -= 1;
      const base = { place: { kind: 'team', id: TEAM, name: 'Atlas' }, my_role: 'curator', counts: { all: 163, review_due: 0, yours: 0 }, next_cursor: null };
      if (section) return { ...base, total: 7, sections: [{ name: section, total: 7 }], items: Array.from({ length: 5 }, (_, i) => row(section, i)) };
      return { ...base, total: 163, sections: names.map((n, i) => ({ name: n, total: i === 0 ? 100 : 7 })), items: Array.from({ length: 100 }, (_, i) => row('S0', i)) };
    };
    state.calls = [];
    const r = await load('team', '');
    expect(asked[0]).toBe('null:100');
    expect(asked.slice(1).sort()).toEqual(names.slice(1).map((n) => `${n}:5`).sort());
    expect(most).toBe(4);
    expect(r.view.sections.map((s: { name: string; rows: unknown[] }) => [s.name, s.rows.length])).toEqual(names.map((n) => [n, 5]));
    expect(state.calls).toHaveLength(1 + 1 + 9);
  });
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
  it('a section asked for by name that fails is left out and the list says it is not all; being signed out still ends it', async () => {
    const real = answers('atlas', 'big');
    state.get = (path) => {
      if (path.includes('section=')) throw new CoreError('failed');
      return real(path);
    };
    // (Alpha and Beta were shown enough by the first read, so nothing was asked for by name: the list is whole)
    expect((await load('team')).view.capped).toBe(false);
    // a first read that shows only Alpha: Beta is asked for by name, fails, and is left out
    state.get = (path) => {
      if (path.includes('section=')) throw new CoreError('failed');
      const b = real(path) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      return path.includes('/pages') ? { ...b, items: b.items.filter((i: Record<string, unknown>) => i.section === 'Alpha'), next_cursor: null } : b;
    };
    const part = await load('team');
    expect(part.view.sections.map((s: { name: string }) => s.name)).toEqual(['Alpha']);
    expect(part.view.capped).toBe(true);
    state.get = (path) => {
      if (path.includes('cursor=')) throw new CoreError('signed_out');
      return real(path);
    };
    expect((await thrown(() => load('team')))?.cause.kind).toBe('signed_out');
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
  it('See all of the pages with no section reads through and keeps only those', async () => {
    state.get = answers('atlas', 'big');
    const r = await load('team', '?other=1');
    expect(r.view.sections).toHaveLength(1);
    expect(r.view.sections[0]).toMatchObject({ name: 'Other pages', seeAll: null });
    expect(r.view.sections[0].rows).toHaveLength(30);
    expect(r.view.allSections).toBe('/team');
  });
  it('one section asked for by name: the core\'s first hundred, and More pages with its cursor', async () => {
    state.get = answers('atlas', 'huge');
    const r = await load('team', '?section=Huge');
    expect(calls()).toEqual(['', '/pages?section=Huge&limit=100']);
    expect(r.view.sections[0].rows).toHaveLength(100);
    expect(r.view.more.href).toMatch(/^\/team\?section=Huge&cursor=/);
    const next = await load('team', `?section=Huge&cursor=${new URL(r.view.more.href, 'http://x').searchParams.get('cursor')}`);
    expect(next.view.sections[0].rows).toHaveLength(50);
    expect(next.view.more).toBeNull();
  });
  it('a list longer than can be read says so; a section the read did not reach is asked for by name, and one with no rows is never drawn', async () => {
    const real = answers('atlas', 'big');
    // a stand-in for a list that never ends and only ever shows Alpha: the read stops at its cap; Beta is found by name; the pages with no section are not reached
    state.get = (path) => {
      if (!path.includes('/pages') || path.includes('section=')) return real(path);
      const u = new URL(path, 'http://x');
      u.searchParams.delete('cursor');
      const b = real(u.pathname + u.search) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      return { ...b, items: b.items.filter((i: Record<string, unknown>) => i.section === 'Alpha'), next_cursor: `again_${state.calls.length}` };
    };
    const r = await load('team');
    expect(r.view.capped).toBe(true);
    expect(r.view.sections.map((s: { name: string; rows: unknown[] }) => [s.name, s.rows.length])).toEqual([['Alpha', 5], ['Beta', 5]]);
    expect(state.calls.some((c) => c.path.includes('section=Beta&limit=5'))).toBe(true);
    // (the read stopped: sixty rows of Alpha twenty-five times is 1,500 rows, the cap, not an endless read)
    expect(state.calls.filter((c) => c.path.includes('/pages') && !c.path.includes('section='))).toHaveLength(25);
  });
  it('the cursor the core refuses sends the person to the same section with their words and filter kept', async () => {
    state.get = (path) => {
      if (path.includes('/pages')) throw new CoreError('bad_request');
      return answers('atlas')(path);
    };
    expect(await thrown(() => load('team', '?q=refund&show=due&section=Phones&cursor=abc'))).toMatchObject({ status: 303, location: '/team?q=refund&show=due&section=Phones' });
  });
});

const newLoad = async (kind: 'team' | 'company', shell = 'atlas') => {
  const mod = kind === 'team' ? await import('../../src/routes/(app)/team/new/+page.server.ts') : await import('../../src/routes/(app)/company/new/+page.server.ts');
  return (mod.load as unknown as (e: unknown) => Promise<Record<string, any>>)(ev(`/${kind}/new`, '', shell)); // eslint-disable-line @typescript-eslint/no-explicit-any
};
describe('the new-page load', () => {
  it('a curator can publish, and can ask another curator when there is one', async () => {
    expect(await newLoad('team')).toEqual({ kind: 'team', name: 'Atlas', canPublish: true, canAsk: true, sections: ['Phones', 'Returns and refunds'], token: expect.stringMatching(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/) });
    state.get = answers('atlas');
    expect(await newLoad('company')).toMatchObject({ kind: 'company', name: 'Example Co', canPublish: true, canAsk: false });
  });
  it('a member can only suggest', async () => {
    state.get = answers('atlasmember');
    expect(await newLoad('team', 'atlasmember')).toMatchObject({ canPublish: false, canAsk: false });
  });
  it('a person in no team is sent back to the list, with no call', async () => {
    expect(await thrown(() => newLoad('team', 'noteam'))).toMatchObject({ status: 303, location: '/team' });
    expect(state.calls).toEqual([]);
  });
  it('a person who may do neither is sent back to the list', async () => {
    state.get = (path) => {
      const b = answers('atlas')(path) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      b.can = { add_page: false, suggest_page: false };
      return b;
    };
    expect(await thrown(() => newLoad('team'))).toMatchObject({ status: 303, location: '/team' });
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
  it('Company has no team id to ask for', async () => {
    state.get = answers('atlasmember');
    state.send = () => ({ proposal: { reviewer: { id: 'x', display_name: 'Ana', is_me: true } }, merged: null });
    const { r } = await post('company', 'suggest', WORDS, { shell: 'atlasmember' });
    expect(r).toMatchObject({ status: 303, location: '/company' });
    // (the person is asked of Nyx for the token's sake, in Company too)
    expect(state.calls.map((c) => c.method + ' ' + c.path)).toEqual(['GET /api/me', 'POST /api/proposals']);
    expect(state.calls[1]!.body).toMatchObject({ new_page: { place: 'company' } });
  });
  it('a publish whose answer cannot be read is not made twice: the list, with a note', async () => {
    state.send = () => ({ nonsense: true });
    const { r, cookies: c } = await post('team', 'publish');
    expect(r).toMatchObject({ status: 303, location: '/team' });
    expect(c.deleted).toEqual(['set:nyx-flash=sent']);
    expect(state.calls.filter((x) => x.method === 'POST')).toHaveLength(1);
  });
  it('a page with no source and no date is refused here: two things are missing, the words kept, the core not asked', async () => {
    const { r } = await post('team', 'publish', { ...WORDS, source_text: '', source_date: '' });
    expect(r).toMatchObject({ status: 422, data: { screen: 'invalid', missing: 2, errors: { sourceText: 'required', sourceDate: 'required' }, values: { title: ' Snow days ', body: 'Call back by noon.' } } });
    expect(state.calls).toEqual([]);
  });
  it('a missing session keeps the words and says signed out; no call', async () => {
    const { r } = await post('team', 'publish', WORDS, { signedIn: false });
    expect(r).toMatchObject({ status: 401, data: { screen: 'signedout', values: { title: ' Snow days ' } } });
    expect(state.calls).toEqual([]);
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
  it('a core that cannot be asked who is in the team keeps the words and says it failed', async () => {
    state.get = () => {
      throw new CoreError('unreachable');
    };
    expect((await post('team', 'suggest')).r).toMatchObject({ status: 503, data: { screen: 'failed' } });
    expect(state.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
  it('the core\'s 422 shows its fields in our words', async () => {
    state.send = () => {
      throw new CoreError('invalid', { error: { fields: [{ field: 'changes.title', code: 'too_long', message: 'secret' }] } });
    };
    expect((await post('team', 'publish')).r).toMatchObject({ status: 422, data: { screen: 'invalid', errors: { title: 'too_long' }, missing: 0 } });
  });
  it('a place that is not there any more keeps the words: a form answer, not an error page', async () => {
    state.send = () => {
      throw new CoreError('not_found');
    };
    expect((await post('team', 'suggest')).r).toMatchObject({ status: 404, data: { screen: 'gone', mode: 'suggest', values: { body: 'Call back by noon.' } } });
  });
  it('a person who is in no team by the time they send keeps the words too; nothing is sent', async () => {
    state.get = () => clone(ME_STATES.noteam);
    expect((await post('team', 'suggest', WORDS, { shell: 'noteam' })).r).toMatchObject({ status: 404, data: { screen: 'noteam', values: { title: ' Snow days ' } } });
    expect(state.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
  it('nobody to decide is the core\'s own 422 on reviewer_id, drawn as its own words', async () => {
    state.send = () => {
      throw new CoreError('invalid', { error: { fields: [{ field: 'reviewer_id', code: 'required' }] } });
    };
    expect((await post('team', 'suggest')).r).toMatchObject({ status: 422, data: { errors: { reviewer: 'required' } } });
  });
  it('a 2xx whose body cannot be read was made: the list, with only "Sent."; and it is not asked again', async () => {
    state.send = () => {
      throw new CoreError('failed', undefined, true, true);
    };
    const { r, cookies: c } = await post('team', 'publish');
    expect(r).toMatchObject({ status: 303, location: '/team' });
    expect(c.deleted).toEqual(['set:nyx-flash=sent']);
    expect(state.calls.filter((x) => x.method === 'POST')).toHaveLength(1);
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
  it('a refused form does not spend its token; a failed send gives a new one to go on with', async () => {
    const token = tokenFor('atlas');
    expect((await post('team', 'publish', { ...WORDS, source_text: '', token })).r).toMatchObject({ status: 422, data: { token } });
    state.send = () => {
      throw new CoreError('unreachable', undefined, false);
    };
    const failed = await post('team', 'publish', { ...WORDS, token });
    expect(failed.r).toMatchObject({ status: 503, data: { screen: 'failed' } });
    expect(failed.r.data.token).not.toBe(token);
    state.send = () => ({ proposal: { reviewer: null }, merged: null });
    expect((await post('team', 'publish', { ...WORDS, token: failed.r.data.token })).r).toMatchObject({ status: 303 });
  });
  it('a token that cannot be asked about (Nyx cannot say who the person is) is not spent', async () => {
    const token = tokenFor('atlas');
    const get = state.get!;
    state.get = () => {
      throw new CoreError('failed');
    };
    expect((await post('team', 'publish', { ...WORDS, token })).r).toMatchObject({ status: 503, data: { screen: 'failed', token } });
    state.get = get;
    expect((await post('team', 'publish', { ...WORDS, token })).r).toMatchObject({ status: 303 });
  });
  it('no token, a made-up one, another person\'s, another form\'s: refused ("Nyx refused it"), nothing sent, a good token given back', async () => {
    for (const extra of [{ token: null }, { token: 'nope' }, { token: tokenFor('atlasmember') }, { token: tokenFor('atlas', 'company') }]) {
      const r = (await post('team', 'publish', WORDS, extra)).r;
      expect(r, JSON.stringify(extra)).toMatchObject({ status: 403, data: { screen: 'refused', values: { title: ' Snow days ' } } });
      expect(r.data.token).toMatch(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/);
    }
    expect(state.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
  it('Enter\'s button sends nothing and keeps the words, with the token they came with', async () => {
    const mod = await import('../../src/routes/(app)/team/new/+page.server.ts');
    const r = (await (mod.actions.stay as unknown as (e: unknown) => Promise<Record<string, any>>)({ ...ev('/team/new'), request: { formData: async () => new Map(Object.entries({ ...WORDS, token: 'tok' })) } })) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(r).toMatchObject({ screen: 'none', mode: null, token: 'tok', values: { title: ' Snow days ' } });
    expect(state.calls).toEqual([]);
  });
});
