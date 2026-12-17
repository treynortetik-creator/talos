import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { as, createTestDb, expectDbError, seedWorld, type TestDb, type World } from './helpers.ts';
import { Client, startApi, type Api } from './api-helpers.ts';
import { FakeClock } from '../src/clock.ts';
import { QUESTIONS, STATUS_SQL } from '../src/setup.ts';
import { withUser } from '../src/db.ts';

let db: TestDb; let w: World; let api: Api; let clock: FakeClock;
const mcps: McpClient[] = [];
const SECRET = 'ZEBRA-9f3a-secret-answer';
const examples: Record<string, unknown> = {};

beforeAll(async () => {
  db = await createTestDb();
  w = await seedWorld(db);
  clock = new FakeClock();
  api = await startApi(db, { clock });
});
afterAll(async () => {
  for (const c of mcps) await c.close().catch(() => {});
  await api.close();
  await db.drop();
  if (process.env.NYX_SETUP_EXAMPLES) writeFileSync(process.env.NYX_SETUP_EXAMPLES, JSON.stringify(examples, null, 2));
});

async function mcp(user: string): Promise<McpClient> {
  const token = (await (await fetch(`${api.base}/dev/token?user=${user}`)).json()).token as string;
  const c = new McpClient({ name: 'nyx-test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  mcps.push(c);
  return c;
}
async function setup(c: McpClient, args: Record<string, unknown>) {
  const r: any = await c.callTool({ name: 'nyx_setup', arguments: args });
  return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError };
}
const status = async (who: Client) => { const r = await who.get('/api/setup-status'); expect(r.status).toBe(200); return r.json; };
async function grant(user: string, revoked = false) {
  await db.admin.query("insert into nyx.oauth_clients (client_id, redirect_uris, client_name) values ('c-' || $1::text, '{https://example.com/cb}', 'Test') on conflict do nothing", [user]);
  await db.admin.query('insert into nyx.oauth_families (user_id, client_id, scope, resource, revoked_at) values ($1, $2, $3, $4, $5)',
    [user, `c-${user}`, 'nyx', `${api.origin}/mcp`, revoked ? new Date() : null]);
  // A redeemed grant holds a refresh token; one that was only approved (code never redeemed) does not, and is not "connected".
  await db.admin.query("insert into nyx.oauth_refresh (token_hash, family_id) select sha256(gen_random_uuid()::text::bytea), f.id from nyx.oauth_families f where f.user_id = $1 and f.client_id = $2", [user, `c-${user}`]);
}
const pagesOf = async (user: string) => (await db.admin.query("select * from nyx.pages where owner_user = $1 and page_type = 'page' order by created_at, title", [user])).rows;

describe('the full flow, state by state', () => {
  it('walks all six states through real MCP calls and HTTP reads', async () => {
    const logs: string[] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); }));
    const ana = await new Client(api).signIn('ana');
    const c = await mcp('ana');

    // not_connected: no live grant (a revoked one does not count).
    await grant(w.ana, true);
    let s = await status(ana);
    expect(s.state).toBe('not_connected'); examples.not_connected = s;
    expect(s.connection.connected).toBe(false);
    expect(s.connect.mcp_url).toBe(`${api.origin}/mcp`);
    expect(s.connect.lines).toEqual([`claude mcp add --transport http --scope user nyx ${api.origin}/mcp`, 'claude mcp login nyx']);
    expect(s.questions).toHaveLength(6);
    expect(s.questions.map((q: any) => q.key)).toEqual(['name_voice', 'work_team', 'off_plate', 'never', 'hours_brief', 'working_on']);
    expect(s.missing_required).toEqual(['never']);
    expect(s.brief).toEqual({ time: '07:30', time_zone: null, first: 'none' });
    expect((await ana.get('/api/start')).json.setup.state).toBe('not_started');

    // connected: a live grant, no answers.
    await grant(w.ana);
    for (let i = 0; i < 50 && !(await db.admin.query('select 1 from nyx.mcp_connections where user_id = $1', [w.ana])).rowCount; i++) await new Promise((r) => setTimeout(r, 40));
    s = await status(ana);
    expect(s.state).toBe('connected'); examples.connected = s;
    expect(s.connection.connected).toBe(true);
    expect(s.connection.since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/); // the MCP calls above (initialize) stamped the connection

    // asking
    const sr = await setup(c, { action: 'sources', sources: [{ kind: 'mail', on: true }, { kind: 'meetings', on: false }] });
    expect(sr.isError).toBe(false);
    expect((await setup(c, { action: 'next' })).text).toMatch(/question 1/);
    expect((await setup(c, { action: 'save', question: 1, answer: 'Call it Moth. Short and direct.' })).text).toMatch(/Next is question 2/);
    s = await status(ana);
    expect(s.state).toBe('asking'); examples.asking = s;
    expect(s.answered).toBe(1); expect(s.current_question).toBe(2);
    expect(s.questions[0]).toMatchObject({ n: 1, state: 'answered', answer: 'Call it Moth. Short and direct.' });
    expect(s.questions[1]).toMatchObject({ n: 2, state: 'asking', answer: null, answered_at: null });
    expect(s.questions[2].state).toBe('not_yet');
    expect(s.sources).toEqual([{ kind: 'mail', name: 'Mail', on: true }, { kind: 'meetings', name: 'Meetings', on: false }]);
    expect(s.quiet_minutes).toBe(0);
    expect((await ana.get('/api/start')).json.setup.state).toBe('in_progress');

    // paused: the fake clock jumps 11 minutes with no activity.
    // from the activity time the database stamped (pg now()), not this process's clock: a server whose clock runs even a few
    // milliseconds ahead (a container on another machine) made "nine minutes later" read as 8
    const t0 = new Date((await db.admin.query('select last_activity_at from nyx.setup where user_id = $1', [w.ana])).rows[0].last_activity_at).getTime();
    clock.set(t0 + 11 * 60_000);
    s = await status(ana);
    expect(s.state).toBe('paused'); examples.paused = s;
    expect(s.quiet_minutes).toBeGreaterThanOrEqual(10);
    clock.set(t0 + 9 * 60_000);
    expect((await status(ana)).state).toBe('asking');
    expect((await status(ana)).quiet_minutes).toBe(9);
    clock.set(t0);

    // finish is refused until it is allowed
    let f = await setup(c, { action: 'finish' });
    expect(f.isError).toBe(true); expect(f.text).toMatch(/all six/);
    await setup(c, { action: 'save', question: 2, answer: 'I run the platform team.' });
    await setup(c, { action: 'save', question: 3, answer: 'Scheduling.' });
    await setup(c, { action: 'save', question: 5, answer: 'Nine to five, brief at 07:30.' });
    await setup(c, { action: 'save', question: 6, answer: 'One. Two. Three.' });
    await setup(c, { action: 'save', question: 4, answer: '   ' }); // all six answered, but 4 is blank
    s = await status(ana);
    expect(s.state).toBe('ready_to_check'); expect(s.answered).toBe(6); expect(s.current_question).toBeNull();
    expect(s.missing_required).toEqual(['never']);
    f = await setup(c, { action: 'finish' });
    expect(f.isError).toBe(true); expect(f.text).toMatch(/question 4/);
    expect(await pagesOf(w.ana)).toHaveLength(0);
    expect((await status(ana)).done).toBe(false);

    await setup(c, { action: 'save', question: 4, answer: `Never send as me. ${SECRET}` });
    s = await status(ana);
    expect(s.state).toBe('ready_to_check'); expect(s.missing_required).toEqual([]); examples.ready_to_check = s;

    // done
    f = await setup(c, { action: 'finish' });
    expect(f.isError).toBe(false);
    s = await status(ana);
    expect(s.state).toBe('done'); expect(s.done).toBe(true); expect(s.done_at).toMatch(/Z$/);
    expect(s.first_pages.map((p: any) => p.title)).toEqual(['How to work with me', 'My work', 'My open items']);
    expect(s.first_pages[0]).toMatchObject({ place: { kind: 'mine' }, owner: { is_me: true } });
    expect(s.brief.first).toBe('making');
    expect(s.current_question).toBeNull(); examples.done_brief_making = s;
    expect((await ana.get('/api/start')).json.setup.state).toBe('done');

    // the second finish is a no-op: the same pages, no duplicates
    const again = await setup(c, { action: 'finish' });
    expect(again.isError).toBe(false);
    const after = await status(ana);
    expect(after.first_pages.map((p: any) => p.id)).toEqual(s.first_pages.map((p: any) => p.id));
    expect(after.done_at).toBe(s.done_at);
    expect(await pagesOf(w.ana)).toHaveLength(3);

    // brief.first: arrived once any brief exists
    await db.admin.query("insert into nyx.pages (place, owner_user, title, body, page_type, brief_state) values ('mine', $1, 'Brief', 'x', 'brief', 'arrived')", [w.ana]);
    s = await status(ana);
    expect(s.brief.first).toBe('arrived'); examples.done_brief_arrived = s;

    spies.forEach((x) => x.mockRestore());
    expect(logs.join('\n')).not.toContain(SECRET);
  });

  it('the three pages are Mine, exact text, titled in order, noted as from set-up in the audit', async () => {
    const pages = await pagesOf(w.ana);
    const by = Object.fromEntries(pages.map((p) => [p.title, p]));
    expect(pages.every((p) => p.place === 'mine' && p.owner_user === w.ana && p.team_id === null)).toBe(true);
    const sect = (n: number, a: string) => `## ${QUESTIONS[n - 1].title}\n\n${a}`;
    expect(by['How to work with me'].body).toBe([sect(1, 'Call it Moth. Short and direct.'), sect(3, 'Scheduling.'), sect(4, `Never send as me. ${SECRET}`), sect(5, 'Nine to five, brief at 07:30.')].join('\n\n'));
    expect(by['My work'].body).toBe(sect(2, 'I run the platform team.'));
    expect(by['My open items'].body).toBe(sect(6, 'One. Two. Three.'));
    const audit = (await db.admin.query("select action, page_id, detail from nyx.audit_log where user_id = $1 and action = 'create'", [w.ana])).rows;
    expect(audit).toHaveLength(3);
    expect(audit.every((a) => a.detail.from === 'setup')).toBe(true);
    expect(new Set(audit.map((a) => a.page_id))).toEqual(new Set(pages.map((p) => p.id)));
    expect((await db.admin.query('select count(*)::int as n from nyx.open_items')).rows[0].n).toBe(0);
  });

  it('answer text is never in the audit: only the question number', async () => {
    const rows = (await db.admin.query("select action, detail from nyx.audit_log where user_id = $1 and action = 'setup_save'", [w.ana])).rows;
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const r of rows) expect(Object.keys(r.detail)).toEqual(['question']);
    expect(JSON.stringify((await db.admin.query('select detail from nyx.audit_log')).rows)).not.toContain(SECRET);
    expect(JSON.stringify((await db.admin.query('select detail from nyx.audit_log')).rows)).not.toContain('Moth');
  });

  it('the titles in the database are the titles in the code', async () => {
    const r = await db.admin.query('select nyx.setup_title(n) as t from generate_series(1, 6) n order by n');
    expect(r.rows.map((x) => x.t)).toEqual(QUESTIONS.map((q) => q.title));
  });
});

describe('limits and refusals', () => {
  it('answers up to 4,000 characters, questions 1 to 6, known source kinds only', async () => {
    await db.admin.query("insert into nyx.users (handle, display_name) values ('dora', 'Dora')");
    const dora = (await db.admin.query("select id from nyx.users where handle = 'dora'")).rows[0].id as string;
    const c = await mcp('dora');
    expect((await setup(c, { action: 'save', question: 1, answer: 'x'.repeat(4000) })).isError).toBe(false);
    expect((await setup(c, { action: 'save', question: 1, answer: 'x'.repeat(4001) })).isError).toBe(true);
    for (const q of [0, 7, 1.5]) expect((await setup(c, { action: 'save', question: q, answer: 'x' })).isError).toBe(true);
    expect((await setup(c, { action: 'save', answer: 'x' })).isError).toBe(true);
    expect((await setup(c, { action: 'next', question: 9 })).isError).toBe(true);
    expect((await setup(c, { action: 'sources', sources: [{ kind: 'diary', on: true }] })).isError).toBe(true);
    expect((await setup(c, { action: 'sources', sources: [{ kind: 'mail', on: 'yes' }] })).isError).toBe(true);
    expect((await setup(c, { action: 'sources', sources: [{ kind: 'mail', on: true }, { kind: 'mail', on: false }] })).isError).toBe(true);
    expect((await setup(c, { action: 'sources', sources: [{ kind: 'files', on: true, extra: 1 }] })).isError).toBe(true);
    for (const kind of ['mail', 'calendar', 'files', 'chat', 'meetings']) expect((await setup(c, { action: 'sources', sources: [{ kind, on: true }] })).isError).toBe(false);
    expect((await setup(c, { action: 'nope' })).isError).toBe(true);
    const row = (await db.admin.query('select answers from nyx.setup where user_id = $1', [dora])).rows[0];
    expect(row.answers['1'].answer).toHaveLength(4000);
    // a finished set-up takes no more drafts
    for (let q = 1; q <= 6; q++) await setup(c, { action: 'save', question: q, answer: 'a' });
    expect((await setup(c, { action: 'finish' })).isError).toBe(false);
    expect((await setup(c, { action: 'save', question: 2, answer: 'changed' })).isError).toBe(true);
  });
});

describe('nobody reads or touches another person\'s set-up', () => {
  it('ben sees his own set-up, never ana\'s, and cannot write the table or her pages', async () => {
    const ben = await new Client(api).signIn('ben');
    await grant(w.ben);
    const bs = await status(ben);
    expect(bs.state).toBe('connected'); expect(bs.answered).toBe(0); expect(bs.done).toBe(false); expect(bs.first_pages).toEqual([]);
    expect(bs.connection.signed_in_as).toBe('Ben');
    expect(JSON.stringify(bs)).not.toContain('Moth');
    // row-level security: ana's row does not exist for ben, even by id
    expect((await as(db, w.ben, 'select user_id from nyx.setup')).rows.map((r) => r.user_id)).not.toContain(w.ana);
    expect((await as(db, w.ben, 'select 1 from nyx.setup where user_id = $1', [w.ana])).rowCount).toBe(0);
    expect((await as(db, w.ben, "select 1 from nyx.pages where owner_user = $1", [w.ana])).rowCount).toBe(0);
    // the app role has no direct write
    await expectDbError(as(db, w.ben, "update nyx.setup set done = true where user_id = $1", [w.ana]), /permission denied/);
    await expectDbError(as(db, w.ben, "update nyx.setup set done = true"), /permission denied/);
    await expectDbError(as(db, w.ben, "insert into nyx.setup (user_id, done) values ($1, true)", [w.ben]), /permission denied/);
    await expectDbError(as(db, w.ben, "delete from nyx.setup"), /permission denied/);
    // the functions act on the caller only
    const c = await mcp('ben');
    await setup(c, { action: 'save', question: 1, answer: 'Ben answer' });
    const anaRow = (await db.admin.query('select answers from nyx.setup where user_id = $1', [w.ana])).rows[0];
    expect(anaRow.answers['1'].answer).toBe('Call it Moth. Short and direct.');
    await expectDbError(as(db, null, 'select nyx.setup_save(1, $1)', ['x']), /not allowed/);
    await expectDbError(as(db, null, 'select nyx.setup_finish()'), /not allowed/);
    expect((await as(db, null, 'select * from nyx.setup_connection($1)', ['x'])).rowCount).toBe(0);
    // no session, no read
    expect((await new Client(api).get('/api/setup-status')).status).toBe(401);
  });

  it('a bearer token is refused on /api/setup-status', async () => {
    const token = (await (await fetch(`${api.base}/dev/token?user=ana`)).json()).token as string;
    const r = await new Client(api).get('/api/setup-status', { headers: { authorization: `Bearer ${token}` } });
    expect(r.status).toBe(401);
  });
});

describe('the web has no write path', () => {
  it('PUT, POST, PATCH and DELETE on /api/setup-status are 405 and change nothing', async () => {
    const ben = await new Client(api).signIn('ben');
    const before = await status(ben);
    for (const m of ['PUT', 'POST', 'PATCH', 'DELETE']) {
      const r = await ben.req(m, '/api/setup-status', { question: 2, answer: 'web write', done: true });
      expect([404, 405]).toContain(r.status);
      if (r.status === 405) expect(r.headers.get('allow')).toBe('GET');
    }
    for (const p of ['/api/setup', '/api/setup-status/finish', '/api/setup-status/answers']) {
      for (const m of ['PUT', 'POST', 'PATCH']) expect([404, 405]).toContain((await ben.req(m, p, { answer: 'x' })).status);
    }
    expect(await status(ben)).toEqual(before);
  });
});

describe('caching and speed', () => {
  it('has a strong ETag, 304 on If-None-Match, private no-store, and a new tag when it changes', async () => {
    const ana = await new Client(api).signIn('ana');
    const r = await ana.get('/api/setup-status');
    const etag = r.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    const r2 = await ana.get('/api/setup-status', { headers: { 'if-none-match': etag } });
    expect(r2.status).toBe(304); expect(r2.text).toBe('');
    expect(r2.headers.get('etag')).toBe(etag);
    expect(r2.headers.get('cache-control')).toBe('private, no-store');
    expect((await ana.get('/api/setup-status', { headers: { 'if-none-match': '"nope"' } })).status).toBe(200);
    // another person's tag does not match
    const ben = await new Client(api).signIn('ben');
    expect((await ben.get('/api/setup-status', { headers: { 'if-none-match': etag } })).status).toBe(200);
  });

  it('answers quickly (median logged; gate loose for parallel runs)', async () => {
    const ana = await new Client(api).signIn('ana');
    await ana.get('/api/setup-status');
    const times: number[] = [];
    for (let i = 0; i < 100; i++) { const t = performance.now(); await ana.get('/api/setup-status'); times.push(performance.now() - t); }
    times.sort((a, b) => a - b);
    const med = times[50], p95 = times[94];
    console.info(`setup-status timing: median ${med.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
    examples.timing = { median_ms: +med.toFixed(1), p95_ms: +p95.toFixed(1) };
    expect(med).toBeLessThan(250); // a measurement, not a wall: the full suite runs files in parallel
  });
});

async function person(handle: string, tz: string | null = null) {
  const id = (await db.admin.query('insert into nyx.users (handle, display_name, time_zone) values ($1, $1, $2) returning id', [handle, tz])).rows[0].id as string;
  return { id, c: await mcp(handle) };
}
async function answerAll(c: McpClient) {
  for (let q = 1; q <= 6; q++) await setup(c, { action: 'save', question: q, answer: `a${q}` });
}
const stamp = async (id: string) => (await db.admin.query('select last_activity_at as t from nyx.setup where user_id = $1', [id])).rows[0]?.t as Date | undefined;
const pause = () => new Promise((r) => setTimeout(r, 25));

describe('review fixes', () => {
  it('S1: next with all six answered says what to do, and still stamps activity', async () => {
    const p = await person('s1p');
    await answerAll(p.c);
    const before = await stamp(p.id);
    await pause();
    const r = await setup(p.c, { action: 'next' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('All six are answered; pass question 1 to 6');
    expect((await stamp(p.id))!.getTime()).toBeGreaterThan(before!.getTime());
    expect((await setup(p.c, { action: 'next', question: 3 })).isError).toBe(false);
  });

  it('N1: the pages are checked on the person\'s own local date', async () => {
    const east = await person('n1e', 'Pacific/Kiritimati'); const west = await person('n1w', 'Pacific/Honolulu');
    for (const p of [east, west]) {
      await answerAll(p.c);
      await setup(p.c, { action: 'save', question: 4, answer: 'never' });
      expect((await setup(p.c, { action: 'finish' })).isError).toBe(false);
      const rows = (await db.admin.query(
        `select to_char(p.checked_date, 'YYYY-MM-DD') as d, to_char((now() at time zone u.time_zone)::date, 'YYYY-MM-DD') as local, to_char((now() at time zone 'UTC')::date, 'YYYY-MM-DD') as utc
           from nyx.pages p join nyx.users u on u.id = p.owner_user where p.owner_user = $1`, [p.id])).rows;
      expect(rows).toHaveLength(3);
      for (const r of rows) expect(r.d).toBe(r.local);
      (p as any).utc = rows[0].utc; (p as any).local = rows[0].local;
    }
    // the two zones are 25 hours apart, so at least one of them is not the UTC date
    expect([(east as any), (west as any)].some((p) => p.local !== p.utc)).toBe(true);
  });

  it('N2: the 4,000 limit counts characters (code points) in the tool and in SQL', async () => {
    const p = await person('n2p');
    expect((await setup(p.c, { action: 'save', question: 1, answer: '😀'.repeat(4000) })).isError).toBe(false);
    expect((await setup(p.c, { action: 'save', question: 1, answer: '😀'.repeat(4001) })).isError).toBe(true);
    expect((await db.admin.query('select length(answers -> \'1\' ->> \'answer\') as n from nyx.setup where user_id = $1', [p.id])).rows[0].n).toBe(4000);
    await expectDbError(as(db, p.id, 'select nyx.setup_save(1, $1)', ['😀'.repeat(4001)]), /at most 4,000/);
    await as(db, p.id, 'select nyx.setup_save(1, $1)', ['😀'.repeat(4000)]);
  });

  it('N3: the two helper functions are not executable by PUBLIC or the app', async () => {
    const r = await db.admin.query(`select p.proname, has_function_privilege('public', p.oid, 'execute') as pub, has_function_privilege('nyx_app', p.oid, 'execute') as app
      from pg_proc p where p.pronamespace = 'nyx'::regnamespace and p.proname in ('setup_title', 'setup_unanswered', 'setup_row')`);
    expect(r.rows).toHaveLength(3);
    for (const f of r.rows) { expect(f.pub, f.proname).toBe(false); expect(f.app, f.proname).toBe(false); }
  });

  it('N4: every call stamps activity: a repeat finish and refused calls too', async () => {
    const p = await person('n4p');
    await answerAll(p.c);
    await setup(p.c, { action: 'save', question: 4, answer: 'never' });
    expect((await setup(p.c, { action: 'finish' })).isError).toBe(false);
    let last = (await stamp(p.id))!.getTime();
    const calls: Record<string, unknown>[] = [
      { action: 'finish' }, // repeat
      { action: 'save', question: 1, answer: 'late' }, // refused: finished
      { action: 'save', question: 9, answer: 'x' }, // refused: bad question
      { action: 'bogus' }, // refused: unknown action
      { action: 'status' },
    ];
    for (const a of calls) {
      await pause();
      await setup(p.c, a);
      const now = (await stamp(p.id))!.getTime();
      expect(now, JSON.stringify(a)).toBeGreaterThan(last);
      last = now;
    }
    // and a refused finish before set-up is complete
    const q = await person('n4q');
    await setup(q.c, { action: 'save', question: 1, answer: 'x' });
    const b = (await stamp(q.id))!.getTime();
    await pause();
    expect((await setup(q.c, { action: 'finish' })).isError).toBe(true);
    expect((await stamp(q.id))!.getTime()).toBeGreaterThan(b);
  });

  it('N5: the brief probe on pages does not run until set-up is done', async () => {
    const pagesLoops = async (id: string) => {
      const plan = await withUser(db.app, id, async (c) => (await c.query(`explain (analyze, format json) ${STATUS_SQL}`, [id, `${api.origin}/mcp`])).rows[0]['QUERY PLAN']);
      let n = 0;
      const walk = (x: any) => { if (x && typeof x === 'object') { if (x['Relation Name'] === 'pages') n += x['Actual Loops'] ?? 0; Object.values(x).forEach(walk); } };
      walk(plan);
      return n;
    };
    const p = await person('n5p');
    await setup(p.c, { action: 'save', question: 1, answer: 'x' });
    expect(await pagesLoops(p.id)).toBe(0);
    await answerAll(p.c);
    await setup(p.c, { action: 'save', question: 4, answer: 'never' });
    await setup(p.c, { action: 'finish' });
    expect(await pagesLoops(p.id)).toBeGreaterThan(0);
  });
});
