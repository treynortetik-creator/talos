// A stand-in for the core, only as far as this web app talks to it. Not shipped; src never imports it.
// It answers the API shapes of docs/API.md (fixtures.ts), the page paths of src/lib/server/paths.ts, and, behind the test-only front (front.ts),
// the contract's /auth answers. It checks every request the way the real core does where the web app could get it wrong:
//   - the session is ONE cookie, named nyx_dev, with a value this mock has issued; any other cookie in the header, or an Authorization header, fails the request and is recorded;
//   - a write must carry Origin exactly equal to the public origin (the front's address), else 403 bad_origin.
// Which fixture answers is picked by the state the tests set at /__state (nothing else: no header picks one). /__log lists what was asked, /__violations what was done wrong.
import http from 'node:http';
import { validReturnTo } from '../../src/lib/returnto.ts';
import { PATHS } from '../../src/lib/server/paths.ts';
import { GOOD_SESSION, RIGHT_PASSWORD, GOOD_SECRET, BUSY_SECRET, BROKEN_SECRET } from './constants.ts';
import { createAnswer, resetSearch, searchAnswer } from './search.ts';
import * as R from './reviews.ts';
import * as HX from './history.ts';
import * as IM from './imports.ts';
import { graphAnswer, graphCalls, resetGraph } from './graph.ts';
import { pagesAnswer, placeAnswer, proposalAnswer, resetPlaces, seenBy } from './places.ts';
import { DEFAULT_STATE, ME_BODY, ME_STATES, PAGES, UNAUTH, ZONE, answer, at, type MockState } from './fixtures.ts';

const port = Number(process.env.PORT ?? 44940);
const PUBLIC = process.env.MOCK_PUBLIC_ORIGIN ?? 'http://localhost:44942';
const COOKIE = 'nyx_dev';

type State = MockState & { settings: string; write: string; search: string; lists: string; reviews: string; failMe: number; restore: string; graph: string; imports: string };
const fresh = (): State => ({ ...DEFAULT_STATE, settings: 'ok', write: 'ok', search: 'ok', lists: 'ok', reviews: 'none', failMe: 0, restore: 'ok', graph: 'ok', imports: '' });
/** How many times /api/me was asked since the state was set: `failMe: n` makes the n-th answer a 500, once (a core that falters for a moment). */
let meCalls = 0;
let state = fresh();
let log: string[] = [];
let violations: string[] = [];
let posts: { path: string; origin: string | null; fields: string[] }[] = [];
let checks: { path: string; origin: string | null; fields: string[] }[] = [];
let writes: { origin: string | null; body: unknown }[] = [];
let zoneWritten: string | null = null;
let usedSecret = false;
/** The pages as they stand: a save changes them; every /__state starts from the fixtures again. */
let pages: Record<string, J> = {};
/** A session's person, when it was made by /auth/dev (the three people the real suite signs in as). The e2e suite's own session has none: the plain fixtures. */
const people = new Map<string, string>();
const sessions = new Set<string>([GOOD_SESSION]);
const waiters = new Set<() => void>();
pages = structuredClone(PAGES) as Record<string, J>;

const body = (req: http.IncomingMessage, max = 1_000_000): Promise<string | null> =>
  new Promise((ok) => {
    let s = '';
    let over = false;
    req.on('data', (c: Buffer) => {
      s += c;
      if (s.length > max) over = true;
    });
    req.on('end', () => ok(over ? null : s));
  });

const cookies = (req: http.IncomingMessage): [string, string][] =>
  (req.headers.cookie ?? '').split(';').map((p) => p.trim()).filter(Boolean).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]);

const mint = (who: string, person?: string): string => {
  const v = `sess-${who}-${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
  sessions.add(v);
  if (person) people.set(v, person);
  return v;
};
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
/**
 * Three people who are told apart, so the real-core rules can be run against this mock (to prove the command, not the core): each has their own name and their own
 * private items and pages, ana and ben are in team Atlas and cleo in none, and the reviews waiting differ. Only for a session /auth/dev made.
 */
const asPerson = (handle: string, path: string, body: J): J => {
  const reviews = handle === 'ana' ? 3 : handle === 'ben' ? 1 : 0;
  if (path === PATHS.me) return { ...body, display_name: cap(handle), reviews_waiting: reviews, teams: handle === 'cleo' ? [] : [{ id: body.teams?.[0]?.id ?? 'x', name: 'Atlas', role: 'member' }] };
  if (path !== PATHS.start) return body;
  const b = JSON.parse(JSON.stringify(body)) as J;
  b.open_items.items.forEach((i: J, n: number) => (i.text = `${cap(handle)} private item number ${n}`));
  b.recent_pages.forEach((r: J, n: number) => (r.title = `${cap(handle)} private page number ${n}`));
  if (b.latest_brief) for (const [part, lines] of Object.entries<J[]>(b.latest_brief.parts)) lines.forEach((l: J, n: number) => (l.text = `${cap(handle)} brief line ${part} ${n}`));
  b.suggestions.items.forEach((x: J, n: number) => (x.title = `${cap(handle)} suggestion number ${n}`));
  b.reviews = { total: reviews, items: b.reviews.items.slice(0, reviews) };
  b.reading = handle === 'cleo' ? b.reading.filter((r: J) => r.place.kind === 'company') : b.reading.map((r: J) => (r.place.kind === 'team' ? { ...r, place: { ...r.place, name: 'Atlas' } } : r));
  return b;
};
/** GET and PUT /api/settings: the contract's one shape (docs/API.md section 15). The zone is the one written, else the fixtures' own. */
const settingsBody = (written: string | null): J => ({
  time_zone: written ?? ZONE,
  time_zone_set: written !== null || ME_BODY.time_zone_set === true,
  places: [{ place: { kind: 'mine', id: 'mine', name: 'Mine' }, role: 'owner' }],
  brief: { enabled: true, time: '06:37', workdays: ['mon', 'tue', 'wed', 'thu', 'fri'], last: null },
  sources: [],
  backups: { gone_within_days: 35 },
});
const points = (s: string): number => [...s.normalize('NFC')].length;
const COMMON = new Set(['passwordpassword', '123456789012', 'qwertyuiopas']);

const invalid = (fields: { field: string; code: string }[]) => ({ error: { code: 'validation_failed', message: 'x', fields: fields.map((f) => ({ ...f, message: 'secret detail' })) } });
const isDay = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const reviewOf = (by: string): J => {
  const left = Math.round((Date.parse(`${by}T00:00:00Z`) - Date.parse('2026-12-08T00:00:00Z')) / 86_400_000);
  return { by, status: left < 0 ? 'late' : left <= 7 ? 'due_soon' : 'ok', days_left: left };
};

/** Pages deleted so far, by id: a repeat of a delete answers the same 200. */
const gone: Record<string, J> = {};
/** The pages a delete took out of `pages`, as they were, for a restore to put back. */
const binned: Record<string, J> = {};
/** DELETE /api/pages/:id?base_version=n: the contract's rules (403 not_yours, 404, 409 with the page now, 422 bad_format; a repeat is the same 200). */
function deleteOne(id: string, base: string | null, origin: string | null, json: (status: number, b: unknown) => void): void {
  writes.push({ origin, body: { delete: id, base_version: base } });
  if (origin !== PUBLIC) return json(403, { error: { code: 'bad_origin', message: 'Cross-site request refused.' } });
  if (state.write === 'down') return json(503, { error: { code: 'unavailable', message: 'down' } });
  if (state.write === 'forbidden') return json(403, { error: { code: 'not_yours', message: 'secret detail' } });
  if (state.write === 'error') return json(500, { error: { code: 'server_error', message: 'secret detail' } });
  if (gone[id]) return json(200, gone[id]);
  const pg = pages[id];
  if (!pg) return json(404, { error: { code: 'not_found', message: 'x' } });
  if (pg.place.kind !== 'mine' || !pg.can.edit) return json(403, { error: { code: 'not_yours', message: 'x' } });
  if (base === null || !/^\d{1,9}$/.test(base)) return json(422, invalid([{ field: 'base_version', code: 'bad_format' }]));
  if (Number(base) !== pg.version) return json(409, { error: { code: 'version_conflict', message: 'Someone else changed this page.', current_version: pg.version, current: pg } });
  binned[id] = pg;
  delete pages[id];
  gone[id] = { id, deleted_at: at('2026-12-08', '09:41'), gone_after: at('2027-01-07', '09:41') };
  return json(200, gone[id]);
}

/**
 * POST /api/pages/:id/restore: no body, no base_version. 200 {page, restored_at} (the same content, a new version); 404 not_found (none, not theirs, past
 * 30 days or purged: `restore: 'purged'` plays the last two); 409 not_deleted (the page is live); 403 bad_origin.
 */
function restoreOne(id: string, origin: string | null, json: (status: number, b: unknown) => void): void {
  writes.push({ origin, body: { restore: id } });
  if (origin !== PUBLIC) return json(403, { error: { code: 'bad_origin', message: 'Cross-site request refused.' } });
  if (state.write === 'down') return json(503, { error: { code: 'unavailable', message: 'down' } });
  if (state.write === 'error') return json(500, { error: { code: 'server_error', message: 'secret detail' } });
  // `restore: 'live_but_gone'`: the core says not_deleted, yet the page cannot be read (it was purged, or made unreadable, in between)
  if (pages[id] || state.restore === 'live_but_gone') return json(409, { error: { code: 'not_deleted', message: 'That page is not deleted.' } });
  const pg = binned[id];
  if (!pg || !gone[id] || state.restore === 'purged') return json(404, { error: { code: 'not_found', message: 'x' } });
  const me = { id: '11111111-aaaa-4aaa-8aaa-000000000001', display_name: 'Tamsin Okafor', is_me: true };
  const next: J = { ...pg, version: pg.version + 1, updated_at: at('2026-12-08', '09:45'), updated_by: me };
  next.last_change = { version: next.version, at: next.updated_at, by: me, self_approved: false };
  pages[id] = next;
  delete binned[id];
  delete gone[id];
  return json(200, { page: next, restored_at: next.updated_at });
}

/** PUT /api/pages/:id (docs/API.md 8.2): the rules of the real core, as far as the web app can get them wrong. */
function savePage(id: string, origin: string | null, raw: string, json: (status: number, b: unknown) => void): void {
  let b: J;
  try {
    b = JSON.parse(raw) as J;
  } catch {
    return json(400, { error: { code: 'bad_request', message: 'bad json' } });
  }
  writes.push({ origin, body: b });
  if (origin !== PUBLIC) return json(403, { error: { code: 'bad_origin', message: 'Cross-site request refused.' } });
  if (state.write === 'down') return json(503, { error: { code: 'unavailable', message: 'down' } });
  if (state.write === 'forbidden') return json(403, { error: { code: 'forbidden', message: 'secret detail' } });
  if (state.write === 'error') return json(500, { error: { code: 'server_error', message: 'secret detail' } });
  const pg = pages[id];
  if (!pg) return json(404, { error: { code: 'not_found', message: 'x' } });
  if (pg.place.kind !== 'mine' || pg.kind !== 'page' || !pg.can.edit) return json(403, { error: { code: 'forbidden', message: 'x' } });
  const known = ['base_version', 'title', 'one_line', 'aliases', 'body', 'source', 'review_by'];
  const unknown = Object.keys(b).filter((k) => !known.includes(k));
  if (unknown.length) return json(422, invalid(unknown.map((field) => ({ field, code: 'unknown_field' }))));
  if (!Number.isInteger(b.base_version)) return json(422, invalid([{ field: 'base_version', code: 'required' }]));
  const bad: { field: string; code: string }[] = [];
  const line = (field: string, max: number, need: boolean) => {
    if (!(field in b)) return;
    if (typeof b[field] !== 'string' || (need && !b[field].trim())) bad.push({ field, code: 'required' });
    else if (b[field].length > max) bad.push({ field, code: 'too_long' });
  };
  line('title', 200, true);
  line('one_line', 500, true);
  line('body', 200_000, false);
  if ('source' in b && b.source !== null) {
    const s = b.source as J;
    if (!s || typeof s.text !== 'string' || !s.text.trim()) bad.push({ field: 'source.text', code: 'required' });
    else if (s.text.length > 500) bad.push({ field: 'source.text', code: 'too_long' });
    if (s?.link !== null && s?.link !== undefined && !/^https:\/\/[^\s]+$/.test(String(s.link))) bad.push({ field: 'source.link', code: 'bad_format' });
    if (!isDay(s?.date)) bad.push({ field: 'source.date', code: s?.date == null ? 'required' : 'bad_format' });
  }
  // null clears the date; an empty string is refused (the real core's rule)
  if ('review_by' in b && b.review_by !== null && !isDay(b.review_by)) bad.push({ field: 'review_by', code: 'bad_format' });
  if (bad.length) return json(422, invalid(bad));
  if (b.base_version !== pg.version) return json(409, { error: { code: 'version_conflict', message: 'Someone else changed this page.', current_version: pg.version, current: pg } });
  const next = { ...pg };
  if ('title' in b) next.title = (b.title as string).trim();
  if ('one_line' in b) next.one_line = (b.one_line as string).trim();
  if ('body' in b) next.body = b.body;
  if ('source' in b) next.source = b.source;
  if ('review_by' in b) next.review = b.review_by === null ? null : reviewOf(b.review_by as string);
  const same = ['title', 'one_line', 'body', 'source', 'review'].every((k) => JSON.stringify(next[k]) === JSON.stringify(pg[k]));
  if (same) return json(200, { page: pg, saved_at: at('2026-12-08', '09:41') });
  // a change to the review date alone makes no new version (the core's dates-only rule); the version is still checked above
  if (['title', 'one_line', 'body', 'source'].every((k) => JSON.stringify(next[k]) === JSON.stringify(pg[k]))) {
    pages[id] = next;
    return json(200, { page: next, saved_at: at('2026-12-08', '09:41') });
  }
  const me = { id: '11111111-aaaa-4aaa-8aaa-000000000001', display_name: 'Tamsin Okafor', is_me: true };
  next.version = pg.version + 1;
  next.checked_date = '2026-12-08';
  next.updated_at = at('2026-12-08', '09:41');
  next.updated_by = me;
  next.last_change = { version: next.version, at: next.updated_at, by: me, self_approved: false };
  pages[id] = next;
  return json(200, { page: next, saved_at: next.updated_at });
}

http
  .createServer(async (req, res) => {
    const json = (status: number, b: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(b));
    };
    const text = (status: number, t: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
      res.end(t);
    };
    const redirect = (status: number, to: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { location: to, ...headers });
      res.end();
    };
    const { pathname, search, searchParams } = new URL(req.url ?? '/', 'http://mock');
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const method = req.method ?? 'GET';

    // ---- for the tests
    if (pathname === '/__state') {
      if (method === 'POST') {
        const next = JSON.parse((await body(req)) || '{}') as Partial<State>;
        state = { ...fresh(), ...next };
        log = [];
        violations = [];
        posts = [];
        checks = [];
        writes = [];
        zoneWritten = null;
        usedSecret = false;
        pages = structuredClone(PAGES) as Record<string, J>;
        resetSearch();
        resetPlaces();
        R.resetReviews(state.reviews);
        HX.resetHistory();
        IM.resetImports(state.imports);
        resetGraph();
        meCalls = 0;
        for (const k of Object.keys(gone)) delete gone[k];
        for (const k of Object.keys(binned)) delete binned[k];
        sessions.clear();
        people.clear();
        sessions.add(GOOD_SESSION); // (a test that signed out must not leave the next one signed out)
        for (const w of waiters) w();
      }
      return json(200, state);
    }
    // change what the core does from now on, without starting again (a core that falters in the middle of a test): `failMe: 'next'` fails the next /api/me once
    if (pathname === '/__set' && method === 'POST') {
      const next = JSON.parse((await body(req)) || '{}') as Record<string, unknown>;
      if (next.failMe === 'next') next.failMe = meCalls + 1;
      state = { ...state, ...(next as Partial<State>) };
      if (typeof next.imports === 'string') IM.setImportFlags(next.imports);
      return json(200, state);
    }
    if (pathname.startsWith('/__import') && IM.testRoute({ pathname, method, json, req })) return;
    if (pathname === '/__log') return json(200, log);
    if (pathname === '/__graph-calls') return json(200, graphCalls());
    // someone else saves a new version of a page (a conflict for whoever was editing from an older one)
    if (pathname === '/__bump' && method === 'POST') {
      const id = searchParams.get('id') ?? '';
      const pg = pages[id];
      if (!pg) return json(404, { error: 'no such page' });
      const who = { id: '11111111-aaaa-4aaa-8aaa-000000000002', display_name: 'Bram Ostrow', is_me: false };
      pg.version += 1;
      pg.body = `${pg.body}\n\nBram added this line.`;
      pg.updated_at = searchParams.get('when') === 'now' ? new Date().toISOString().replace(/\.\d+Z$/, 'Z') : at('2026-11-20', '09:30');
      pg.updated_by = who;
      pg.last_change = { version: pg.version, at: pg.updated_at, by: who, self_approved: false };
      return json(200, { version: pg.version });
    }
    // the session ends (a person left a tab open for a day)
    if (pathname === '/__expire' && method === 'POST') {
      sessions.clear();
      return json(200, { expired: true });
    }
    if (pathname === '/__page') return json(200, pages[searchParams.get('id') ?? ''] ?? null);
    // someone else decides a proposal, makes its writer change the words, or saves its page again
    if (pathname === '/__other' && method === 'POST') {
      const a = R.other(searchParams.get('id') ?? '', searchParams.get('do') ?? '', pages);
      return a ? json(200, a) : json(404, { error: 'no such proposal' });
    }
    if (pathname === '/__checked') return json(200, R.checkedPages());
    if (pathname === '/__violations') return json(200, violations);
    if (pathname === '/__posts') return json(200, posts);
    if (pathname === '/__checks') return json(200, checks);
    if (pathname === '/__writes') return json(200, writes);
    if (pathname === '/healthz') return json(200, { ok: true });

    // ---- the contract's /auth answers (they reach this core through the front, which plays the edge)
    if (pathname.startsWith('/auth/')) {
      if (pathname === '/auth/google' && method === 'GET') return redirect(302, '/sign-in?e=not_allowed');
      if (pathname === '/auth/dev' && method === 'GET') {
        const user = searchParams.get('user') ?? '';
        if (!/^[a-z]{1,20}$/.test(user)) return text(404, 'Not Found');
        return redirect(302, validReturnTo(searchParams.get('return_to')) ?? '/', { 'set-cookie': `${COOKIE}=${mint(user, user)}; Path=/; HttpOnly; SameSite=Lax` });
      }
      // POST /auth/check-link: does not use the link up. The order of the answers is the core's: 405, 403, 413, 415, 429, then the answer.
      if (pathname === '/auth/check-link') {
        if (method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
        if (origin !== PUBLIC) {
          violations.push(`bad origin on ${pathname}: ${String(origin)}`);
          return text(403, 'Forbidden');
        }
        const sent = await body(req, 4_096);
        if (sent === null) return text(413, 'Too large');
        if (!/^application\/x-www-form-urlencoded/i.test(String(req.headers['content-type'] ?? ''))) return text(415, 'Unsupported');
        const secret = new URLSearchParams(sent).get('secret');
        checks.push({ path: pathname, origin, fields: [...new URLSearchParams(sent).keys()] });
        if (secret === BUSY_SECRET) return json(429, { error: 'too_many' });
        if (secret === BROKEN_SECRET) return json(500, { error: 'server_error' });
        return json(200, { link: secret === GOOD_SECRET && !usedSecret ? 'alive' : 'dead' });
      }
      if (method !== 'POST' || !['/auth/password', '/auth/set-password', '/auth/sign-out'].includes(pathname)) return text(404, 'Not Found');
      // Origin required, even with no session; a form post's bad Origin is a short plain-text 403 and nothing changes
      if (origin !== PUBLIC) {
        violations.push(`bad origin on ${pathname}: ${String(origin)}`);
        return text(403, 'Forbidden');
      }
      const raw = await body(req, 4_096);
      if (raw === null) return text(413, 'Too large');
      if (pathname === '/auth/sign-out') {
        for (const [n, v] of cookies(req)) if (n === COOKIE) sessions.delete(v);
        return json(200, { signed_out: true, drop_local_data: true }, { 'set-cookie': `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`, 'clear-site-data': '"cache", "storage"' });
      }
      const form = new URLSearchParams(raw);
      posts.push({ path: pathname, origin, fields: [...form.keys()] });
      const password = form.get('password') ?? '';
      if (pathname === '/auth/password') {
        const rt = validReturnTo(form.get('return_to'));
        const back = (code: string) => redirect(303, `/sign-in?e=${code}${rt ? `&return_to=${encodeURIComponent(rt)}` : ''}`);
        const user = form.get('username') ?? '';
        if (user === 'busy') return back('too_many');
        if (points(password) > 256) return back('too_long');
        if (user === 'ana' && password === RIGHT_PASSWORD) return redirect(303, rt ?? '/', { 'set-cookie': `${COOKIE}=${mint('ana')}; Path=/; HttpOnly; SameSite=Lax` });
        return back('no_match');
      }
      const dead = (code: string) => redirect(303, `/choose-password?e=${code}`);
      if (form.get('secret') !== GOOD_SECRET || usedSecret) return dead('link_dead');
      if (points(password) > 256) return dead('too_long');
      if (points(password) < 12) return dead('too_short');
      if (COMMON.has(password)) return dead('too_common');
      usedSecret = true;
      return redirect(303, '/', { 'set-cookie': `${COOKIE}=${mint('ana')}; Path=/; HttpOnly; SameSite=Lax` });
    }

    // ---- the API: the session is one cookie, and nothing else is sent
    log.push(`${method} ${pathname}${search}`);
    if (req.headers.authorization) {
      violations.push(`authorization header on ${pathname}`);
      return json(400, { error: { code: 'bad_request', message: 'no' } });
    }
    const jar = cookies(req);
    if (jar.length > 1 || jar.some(([n]) => n !== COOKIE)) {
      violations.push(`cookies on ${pathname}: ${jar.map(([n]) => n).join(',')}`);
      return json(400, { error: { code: 'bad_request', message: 'no' } });
    }
    if (!jar[0] || !sessions.has(jar[0][1])) return json(UNAUTH.status, UNAUTH.body);

    // the import: the upload (streamed, so its body is not read here), the runs, their items, release, commit, cancel and undo
    if (await IM.importsHandle({ method, pathname, searchParams, req, res, json, origin, PUBLIC, readBody: async () => (await body(req)) ?? '' })) return;
    if (pathname === PATHS.settings) {
      if (method === 'GET') return json(200, settingsBody(zoneWritten));
      if (method === 'PUT') {
        const raw = (await body(req)) ?? '';
        let b: unknown = null;
        try {
          b = JSON.parse(raw);
        } catch {
          return json(400, { error: { code: 'bad_request', message: 'bad json' } });
        }
        writes.push({ origin, body: b });
        if (origin !== PUBLIC) return json(403, { error: { code: 'bad_origin', message: 'Cross-site request refused.' } });
        const keys = b && typeof b === 'object' ? Object.keys(b) : [];
        if (state.settings === 'fail') return json(500, { error: { code: 'server_error', message: 'secret detail' } });
        if (keys.length !== 1 || keys[0] !== 'time_zone' || typeof (b as { time_zone: unknown }).time_zone !== 'string') return json(422, { error: { code: 'validation_failed', message: 'x', fields: [] } });
        zoneWritten = (b as { time_zone: string }).time_zone;
        return json(200, settingsBody(zoneWritten)); // (the same shape as GET, as the contract says)
      }
      return json(405, { error: { code: 'method_not_allowed', message: 'x' } });
    }
    // History: every version of a page, one version with its change, and a Mine page bringing one back
    const hv = /^\/api\/pages\/([^/]+)\/versions(?:\/(\d+|[^/]*)(\/bring-back)?)?$/.exec(pathname);
    if (hv) {
      const hid = decodeURIComponent(hv[1]!);
      const hx = { PUBLIC, write: state.write, shell: state.shell, pages, writes };
      if (method === 'GET' && hv[2] === undefined) {
        const a = HX.versionsAnswer(hid, searchParams, state.shell, pages);
        return json(a.status, a.body);
      }
      if (method === 'GET' && hv[2] !== undefined && !hv[3]) {
        const a = HX.versionAnswer(hid, hv[2], searchParams, state.shell, pages);
        return json(a.status, a.body);
      }
      if (method === 'POST' && hv[2] !== undefined && hv[3]) {
        const a = HX.bringBackAnswer(hid, hv[2], (await body(req)) ?? '', origin, hx);
        return json(a.status, a.body);
      }
    }
    if (method === 'DELETE' && pathname.startsWith('/api/pages/') && !pathname.slice(11).includes('/')) return deleteOne(decodeURIComponent(pathname.slice(11)), searchParams.get('base_version'), origin, json);
    const rest = /^\/api\/pages\/([^/]+)\/restore$/.exec(pathname);
    if (method === 'POST' && rest) return restoreOne(decodeURIComponent(rest[1]!), origin, json);
    if (method === 'PUT' && pathname.startsWith('/api/pages/') && !pathname.slice(11).includes('/')) return savePage(decodeURIComponent(pathname.slice(11)), origin, (await body(req)) ?? '', json);
    if (method === 'POST' && pathname === PATHS.pages) {
      const a = createAnswer((await body(req)) ?? '', origin, { PUBLIC, write: state.write, pages, writes });
      return json(a.status, a.body);
    }
    if (pathname === PATHS.me && method === 'GET') {
      meCalls += 1; // (every ask is counted, so `failMe: 'next'` can name the one that follows)
      if (state.failMe > 0 && meCalls === state.failMe) return json(500, { error: { code: 'server_error', message: 'secret detail' } });
    }
    // the My team and Company lists, and a new shared page (a proposal)
    const listed = /^\/api\/places\/([^/]+)(\/pages)?$/.exec(pathname);
    if (method === 'GET' && listed) {
      const a = listed[2] ? pagesAnswer(decodeURIComponent(listed[1]!), searchParams, state.shell, state.lists) : placeAnswer(decodeURIComponent(listed[1]!), state.shell, state.lists);
      return json(a.status, a.body);
    }
    const rctx = { PUBLIC, write: state.write, shell: state.shell, pages, writes };
    const one = /^\/api\/proposals\/([^/]+)(?:\/(decide|answer|resubmit|withdraw))?$/.exec(pathname);
    if (method === 'GET' && pathname === PATHS.proposals) {
      const a = R.read(null, searchParams, rctx);
      return json(a.status, a.body);
    }
    if (method === 'GET' && one && !one[2]) {
      const a = R.read(decodeURIComponent(one[1]!), searchParams, rctx);
      return json(a.status, a.body);
    }
    if (method === 'POST' && one && one[2]) {
      const fn = { decide: R.decide, answer: R.answer, resubmit: R.resubmit, withdraw: R.withdraw }[one[2] as 'decide'];
      const a = fn(decodeURIComponent(one[1]!), (await body(req)) ?? '', origin, rctx);
      return json(a.status, a.body);
    }
    const chk = /^\/api\/pages\/([^/]+)\/checked$/.exec(pathname);
    if (method === 'POST' && chk) {
      const a = R.checked(decodeURIComponent(chk[1]!), (await body(req)) ?? '', origin, rctx);
      return json(a.status, a.body);
    }
    if (method === 'POST' && pathname === PATHS.proposals) {
      const raw = (await body(req)) ?? '';
      let parsed: J = {};
      try {
        parsed = JSON.parse(raw) as J;
      } catch {
        parsed = {};
      }
      if (parsed && typeof parsed === 'object' && parsed.page_id !== undefined) {
        const a = R.create(raw, origin, rctx);
        return json(a.status, a.body);
      }
      const a = proposalAnswer(raw, origin, { PUBLIC, write: state.write, shell: state.shell, pages, writes });
      return json(a.status, a.body);
    }
    if (method === 'GET' && pathname === PATHS.graphBase) {
      const a = graphAnswer(searchParams, state.graph, state.shell);
      return json(a.status, a.body, a.headers);
    }
    if (method === 'GET' && pathname === '/api/search') {
      const a = searchAnswer(searchParams, state.search);
      return json(a.status, a.body);
    }
    if (method !== 'GET') return json(405, { error: { code: 'method_not_allowed', message: 'x' } });
    const use: MockState = { shell: state.shell, mine: state.mine, setup: state.setup, briefs: state.briefs };
    // a person whose zone was set by the browser reads in it from then on
    const a0 = pathname === PATHS.me && zoneWritten && ME_STATES[use.shell] ? { status: 200, body: { ...ME_STATES[use.shell], time_zone: zoneWritten, time_zone_set: true } } : answer(pathname, use, search, pages);
    const person = people.get(jar[0][1]);
    const a1 = person && a0.status === 200 ? { ...a0, body: asPerson(person, pathname, a0.body as J) } : a0;
    const bits = R.shellBits(state.shell, pages);
    const a2 = bits && a1.status === 200 && pathname === PATHS.me ? { ...a1, body: { ...(a1.body as J), reviews_waiting: bits.count } }
      : bits && a1.status === 200 && pathname === PATHS.start ? { ...a1, body: { ...(a1.body as J), reviews: bits.reviews, suggestions: bits.suggestions, expired_pages: bits.expired_pages } } : a1;
    const a = a2.status === 200 && pathname.startsWith('/api/pages/') ? { ...a2, body: R.withDeciders(seenBy(a2.body as J, state.shell), state.shell) } : a2;
    if ('wait' in a && a.wait) await new Promise<void>((ok) => { const t = setTimeout(ok, 30_000); waiters.add(() => { clearTimeout(t); ok(); }); });
    return json(a.status, a.body);
  })
  .listen(port, '127.0.0.1');
