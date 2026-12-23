import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { as, createTestDb, expectDbError, seedWorld, type TestDb, type World } from './helpers.ts';
import { Client, startApi, type Api } from './api-helpers.ts';
import { FakeClock } from '../src/clock.ts';
import { QUESTIONS } from '../src/setup.ts';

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

