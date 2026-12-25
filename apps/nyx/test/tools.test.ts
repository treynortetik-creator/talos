import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addPage, createTestDb, seedWorld, PAST, type TestDb, type World } from './helpers.ts'
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';

let db: TestDb; let w: World; let srv: http.Server; let base: string; let auth: DevTokenAuth;
const clients: Client[] = [];

beforeAll(async () => {
  db = await createTestDb();
  w = await seedWorld(db);
  auth = new DevTokenAuth(Buffer.from('test-only-key-test-only-key-test-only'));
  srv = createNyxServer({ pool: db.app, verifier: auth, dev: { auth, enabled: true } });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await new Promise((r) => srv.close(r));
  await db.drop();
});

async function connect(user: string): Promise<Client> {
  const token = (await (await fetch(`${base}/dev/token?user=${user}`)).json()).token as string;
  const c = new Client({ name: 'nyx-test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r: any = await c.callTool({ name, arguments: args });
  return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError };
}
const uuidIn = (s: string) => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(s)![0];

describe('search, open, nothing found, wrapper', () => {
  it('a stranger\'s mine page is "nothing", by id and by title', async () => {
    const anaMine = await addPage(db, { place: 'mine', owner: w.ana, title: 'Ana private idea', body: 'x' });
    const cleo = await connect('cleo');
    expect((await call(cleo, 'nyx_open', { id: anaMine })).text).toBe('Nyx has nothing on this');
    expect((await call(cleo, 'nyx_open', { title: 'Ana private idea' })).text).toBe('Nyx has nothing on this');
    expect((await call(cleo, 'nyx_search', { q: 'private idea' })).text).toBe('Nyx has nothing on this');
  });
});

describe('audit of team and company reads', () => {
  it('one row per tool call listing page ids; none for mine-only', async () => {
    const before = (await db.admin.query('select count(*)::int n from nyx.audit_log')).rows[0].n;
    const p1 = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Audit sample alpha' });
    const p2 = await addPage(db, { place: 'company', owner: w.ana, title: 'Audit sample beta' });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Audit sample gamma' });
    const ben = await connect('ben');
    const maxId = async () => Number((await db.admin.query('select coalesce(max(id),0) as m from nyx.audit_log')).rows[0].m);
    const startId = await maxId();
    await call(ben, 'nyx_search', { q: 'audit sample' });
    const rows = (await db.admin.query('select user_id, action, detail from nyx.audit_log where id > $1', [startId])).rows;
    expect(rows.length).toBe(1);
    expect(rows[0].user_id).toBe(w.ben);
    expect(rows[0].action).toBe('read');
    expect(rows[0].detail.page_ids.sort()).toEqual([p1, p2].sort());
    await call(ben, 'nyx_search', { q: 'gamma' });
    expect((await db.admin.query('select count(*)::int n from nyx.audit_log')).rows[0].n).toBe(before + 1);
    await call(ben, 'nyx_open', { id: p1 });
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action='read' and page_id=$1", [p1])).rows[0].n).toBe(1);
  });
});

describe('nyx_remember', () => {
  it('cannot touch another user\'s page', async () => {
    const id = await addPage(db, { place: 'mine', owner: w.ana, title: 'Ana only', body: 'x' });
    const ben = await connect('ben');
    expect((await call(ben, 'nyx_remember', { action: 'update', id, body: 'hacked' })).isError).toBe(true);
    expect((await call(ben, 'nyx_remember', { action: 'delete', id })).isError).toBe(true);
    expect((await db.admin.query('select body, status from nyx.pages where id=$1', [id])).rows[0]).toEqual({ body: 'x', status: 'current' });
  });
});

describe('save_run', () => {
  const args = (run_id: string) => ({
    action: 'save_run', run_id,
    pages: [{ title: 'Run page one', body: 'alpha' }, { title: 'Run page two', body: 'beta' }],
    brief: { title: 'Brief for run', body: 'all good', state: 'arrived' },
  });
  it('is idempotent on run_id and returns the first result', async () => {
    const ben = await connect('ben');
    const a = await call(ben, 'nyx_remember', args('run-001'));
    expect(a.isError).toBe(false);
    const n1 = (await db.admin.query("select count(*)::int n from nyx.pages where owner_user=$1 and title like 'Run page%'", [w.ben])).rows[0].n;
    const b = await call(ben, 'nyx_remember', { ...args('run-001'), pages: [{ title: 'Different', body: 'x' }] });
    expect(b.text).toBe(a.text);
    const n2 = (await db.admin.query("select count(*)::int n from nyx.pages where owner_user=$1 and (title like 'Run page%' or title='Different')", [w.ben])).rows[0].n;
    expect(n2).toBe(n1);
    expect((await db.admin.query("select count(*)::int n from nyx.runs where run_id='run-001'")).rows[0].n).toBe(1);
    expect((await db.admin.query("select count(*)::int n from nyx.pages where page_type='brief' and title='Brief for run'")).rows[0].n).toBe(1);
  });
  it('is atomic: a bad page rolls the whole run back', async () => {
    const ben = await connect('ben');
    const r = await call(ben, 'nyx_remember', { action: 'save_run', run_id: 'run-bad', pages: [{ title: 'Should vanish', body: 'x' }, { title: '' }], brief: { title: 'B', state: 'arrived' } });
    expect(r.isError).toBe(true);
    expect((await db.admin.query("select count(*)::int n from nyx.pages where title='Should vanish'")).rows[0].n).toBe(0);
    expect((await db.admin.query("select count(*)::int n from nyx.runs where run_id='run-bad'")).rows[0].n).toBe(0);
  });
});

describe('mined provenance', () => {
  it('records kind, id, link, quote and returns the existing item on a duplicate', async () => {
    const ben = await connect('ben');
    const item = { title: 'Mined supplier note', body: 'price went up', source_kind: 'email', source_id: 'msg-100', link: 'https://example.test/m/100', quote: 'prices rise on the first' };
    const first = await call(ben, 'nyx_remember', { action: 'save_run', run_id: 'mine-1', pages: [item], brief: { title: 'Brief mine-1', state: 'arrived' } });
    const row = (await db.admin.query("select id, source_kind, source_id, link, quote from nyx.pages where title='Mined supplier note'")).rows;
    expect(row.length).toBe(1);
    expect(row[0]).toMatchObject({ source_kind: 'email', source_id: 'msg-100', link: 'https://example.test/m/100', quote: 'prices rise on the first' });
    // same source in a later run, and via create: no error, no new page, existing id returned
    const again = await call(ben, 'nyx_remember', { action: 'save_run', run_id: 'mine-2', pages: [{ ...item, title: 'Mined supplier note again' }], brief: { title: 'Brief mine-2', state: 'arrived' } });
    expect(again.isError).toBe(false);
    expect(again.text).toContain(row[0].id);
    expect(again.text).toMatch(/existing/);
    const viaCreate = await call(ben, 'nyx_remember', { action: 'create', title: 'Dup', source_kind: 'email', source_id: 'msg-100' });
    expect(viaCreate.isError).toBe(false);
    expect(viaCreate.text).toContain(row[0].id);
    expect((await db.admin.query("select count(*)::int n from nyx.pages where source_kind='email' and source_id='msg-100' and owner_user=$1", [w.ben])).rows[0].n).toBe(1);
    void first;
  });
});

describe('brief pages', () => {
  it('start page says unread, then opened at <time>; opened_at is set only on the first owner open', async () => {
    const dan = await connect('ben');
    await call(dan, 'nyx_remember', { action: 'save_run', run_id: 'brief-a', pages: [], brief: { title: 'Morning brief A', body: 'two things', state: 'partial', missing: ['calendar'] } });
    const start1 = (await call(dan, 'nyx_search', {})).text;
    expect(start1).toContain('Morning brief A');
    expect(start1).toMatch(/partial/);
    expect(start1).toContain('calendar');
    expect(start1).toMatch(/unread/);
    expect(start1).not.toMatch(/opened at/);
    const briefId = (await db.admin.query("select id from nyx.pages where title='Morning brief A'")).rows[0].id;
    // another user cannot open it, and that does not stamp it
    const cleo = await connect('cleo');
    expect((await call(cleo, 'nyx_open', { id: briefId })).text).toBe('Nyx has nothing on this');
    expect((await db.admin.query('select opened_at from nyx.pages where id=$1', [briefId])).rows[0].opened_at).toBeNull();
    const o = await call(dan, 'nyx_open', { id: briefId });
    expect(o.text).toContain('partial');
    expect(o.text).toContain('calendar');
    const t1 = (await db.admin.query('select opened_at, version from nyx.pages where id=$1', [briefId])).rows[0];
    expect(t1.opened_at).not.toBeNull();
    expect(t1.version).toBe(1); // opening is not a content write
    const start2 = (await call(dan, 'nyx_search', {})).text;
    expect(start2).toMatch(/opened at/);
    expect(start2).not.toMatch(/unread/);
    await call(dan, 'nyx_open', { id: briefId });
    const t2 = (await db.admin.query('select opened_at from nyx.pages where id=$1', [briefId])).rows[0];
    expect(t2.opened_at.getTime()).toBe(t1.opened_at.getTime());
  });
});

describe('proposals through the tools', () => {
  it('propose, queue, stale refusal, merge and reject', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Studio keys', body: 'two keys' });
    const ben = await connect('ben'); const ana = await connect('ana'); const cleo = await connect('cleo');
    const mk = (title: string) => call(ben, 'nyx_propose', { page_id: page, place: 'team', changes: { title }, reason: 'renamed', source: 'door sign', source_date: PAST });
    const p1 = await mk('Studio keys v2'); expect(p1.isError).toBe(false);
    const p2 = await mk('Studio keys v3'); expect(p2.isError).toBe(false);
    const id1 = uuidIn(p1.text); const id2 = uuidIn(p2.text);
    const q = await call(ana, 'nyx_review', {});
    expect(q.text).toContain(id1); expect(q.text).toContain(id2);
    expect((await call(cleo, 'nyx_review', {})).text).not.toContain(id1);
    expect((await call(ben, 'nyx_review', { proposal_id: id1, decision: 'merge' })).isError).toBe(true);
    const m = await call(ana, 'nyx_review', { proposal_id: id1, decision: 'merge', note: 'ok' });
    expect(m.isError).toBe(false);
    const stale = await call(ana, 'nyx_review', { proposal_id: id2, decision: 'merge' });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/stale proposal/);
    const rj = await call(ana, 'nyx_review', { proposal_id: id2, decision: 'reject', note: 'superseded' });
    expect(rj.isError).toBe(false);
    expect((await db.admin.query('select title, version from nyx.pages where id=$1', [page])).rows[0]).toEqual({ title: 'Studio keys v2', version: 2 });
  });
});
