import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startApi, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api; const clients: McpClient[] = [];
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); api = await startApi(db); });
afterAll(async () => { for (const c of clients) await c.close().catch(() => {}); await api.close(); await db.drop(); });
async function connect(user: string) {
  const token = (await (await fetch(`${api.base}/dev/token?user=${user}`)).json()).token as string;
  const c = new McpClient({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  clients.push(c); return c;
}
const call = async (c: McpClient, args: Record<string, unknown>) => {
  const r: any = await c.callTool({ name: 'nyx_remember', arguments: args });
  return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError };
};
const brief = { title: 'B', state: 'arrived' };
const item = { title: 'Mined note', body: 'old text', source_kind: 'email', source_id: 'm-1', link: 'https://example.com/m/1' };

async function archivedPage(c: McpClient, id: string) {
  await call(c, { action: 'save_run', run_id: `seed-${id}`, pages: [{ ...item, source_id: id, title: `Mined ${id}` }], brief: { ...brief, title: `B ${id}` } });
  const pid = (await db.admin.query("select id from nyx.pages where source_id=$1 and owner_user=$2", [id, w.ben])).rows[0].id as string;
  await db.admin.query("update nyx.pages set status='archived' where id=$1", [pid]);
  return pid;
}

describe('archived sources', () => {
  it('save_run never un-archives and reports "archived, left alone: N"; the rest of the run still saves', async () => {
    const ben = await connect('ben');
    const pid = await archivedPage(ben, 'a1');
    const r = await call(ben, { action: 'save_run', run_id: 'run-a1', pages: [{ ...item, source_id: 'a1', title: 'Mined a1 new', body: 'NEW' }, { title: 'Fresh page', body: 'f' }], brief });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/archived, left alone: 1/);
    expect((await db.admin.query('select status, body, version from nyx.pages where id=$1', [pid])).rows[0]).toMatchObject({ status: 'archived', body: 'old text' });
    expect((await db.admin.query("select count(*)::int n from nyx.pages where title='Fresh page'")).rows[0].n).toBe(1);
    const again = await call(ben, { action: 'save_run', run_id: 'run-a1', pages: [], brief }); // idempotent replay keeps the note
    expect(again.text).toBe(r.text);
  });
  it('a run with nothing archived says nothing about it', async () => {
    const ben = await connect('ben');
    const r = await call(ben, { action: 'save_run', run_id: 'run-clean', pages: [{ title: 'Clean one', body: 'c' }], brief });
    expect(r.text).not.toMatch(/archived/);
  });
  it('create with the source of an archived page answers "archived on <date>; pass bring_back" and changes nothing', async () => {
    const ben = await connect('ben');
    const pid = await archivedPage(ben, 'a2');
    const r = await call(ben, { action: 'create', title: 'Retry', body: 'x', source_kind: 'email', source_id: 'a2' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/archived on \d{4}-\d\d-\d\d; pass bring_back: true to restore it/);
    expect((await db.admin.query('select status from nyx.pages where id=$1', [pid])).rows[0].status).toBe('archived');
  });
  it('bring_back: true restores it with the new text as a new version, logged "brought back"', async () => {
    const ben = await connect('ben');
    const pid = await archivedPage(ben, 'a3');
    const v0 = (await db.admin.query('select version from nyx.pages where id=$1', [pid])).rows[0].version;
    const r = await call(ben, { action: 'create', title: 'Back again', body: 'revived text', source_kind: 'email', source_id: 'a3', bring_back: true });
    expect(r.isError).toBe(false);
    expect(r.text).toContain(pid);
    expect((await db.admin.query('select status, title, body, version from nyx.pages where id=$1', [pid])).rows[0]).toMatchObject({ status: 'current', title: 'Back again', body: 'revived text', version: v0 + 1 });
    expect((await db.admin.query("select count(*)::int n from nyx.page_versions where page_id=$1", [pid])).rows[0].n).toBe(v0 + 1);
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action='bring_back' and page_id=$1 and user_id=$2", [pid, w.ben])).rows[0].n).toBe(1);
  });
  it('bring_back on a page that is not archived changes nothing (same as before)', async () => {
    const ben = await connect('ben');
    await call(ben, { action: 'create', title: 'Live one', body: 'live', source_kind: 'email', source_id: 'live-1' });
    const r = await call(ben, { action: 'create', title: 'Live again', body: 'other', source_kind: 'email', source_id: 'live-1', bring_back: true });
    expect(r.text).toMatch(/Already saved/);
    expect((await db.admin.query("select body from nyx.pages where source_id='live-1' and owner_user=$1", [w.ben])).rows[0].body).toBe('live');
  });
  it('another person\'s archived page is not touched or revealed', async () => {
    const ben = await connect('ben'); const cleo = await connect('cleo');
    await archivedPage(ben, 'a4');
    const r = await call(cleo, { action: 'create', title: 'Cleo copy', body: 'x', source_kind: 'email', source_id: 'a4' });
    expect(r.isError).toBe(false);
    expect(r.text).not.toMatch(/archived/);
  });
});
