import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startApi, Client, uuid, type Api } from './api-helpers.ts';
import { FakeClock } from '../src/clock.ts';
import { purgeDeleted, startPurgeTimer, DAY_MS } from '../src/purge.ts';
import { withUser } from '../src/db.ts';
import { restoreDeleted } from '../src/restore.ts';
import { runAdmin } from '../src/admin.ts';

let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client; let cleo: Client;
const mcps: McpClient[] = [];
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
});
afterAll(async () => { for (const c of mcps) await c.close().catch(() => {}); await api.close(); await db.drop(); });

async function connect(user: string) {
  const token = (await (await fetch(`${api.base}/dev/token?user=${user}`)).json()).token as string;
  const c = new McpClient({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  mcps.push(c); return c;
}
const tool = async (c: McpClient, name: string, args: Record<string, unknown>) => {
  const r: any = await c.callTool({ name, arguments: args });
  return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError };
};
let n = 0;
const mine = (owner: string, title: string, body = 'body words', extra: Record<string, unknown> = {}) => addPage(db, { place: 'mine', owner, title, body, ...extra });
const ver = async (id: string) => (await db.admin.query('select version from nyx.pages where id = $1', [id])).rows[0].version as number;
const row = async (id: string) => (await db.admin.query('select status, deleted_at, version from nyx.pages where id = $1', [id])).rows[0];
const del = (c: Client, id: string, v: number | string | null) => c.del(`/api/pages/${id}${v === null ? '' : `?base_version=${v}`}`);
const audits = async (id: string, action: string) => (await db.admin.query('select * from nyx.audit_log where page_id = $1 and action = $2', [id, action])).rows;
/** The owner's form of the purge with a chosen cutoff (what the admin command runs as nyx_owner). */
const purgeAt = async (clockMs: number) => (await db.admin.query('select nyx.purge_deleted($1) as n', [new Date(clockMs - 30 * DAY_MS)])).rows[0].n as number;
const backdate = (id: string, days: number) => db.admin.query("update nyx.pages set deleted_at = now() - ($2::int * interval '1 day') where id = $1", [id, days]);
const uniq = () => `Zq${++n}wx${Math.random().toString(36).slice(2, 8)}`;

describe('DELETE /api/pages/:id', () => {
  it('200 { id, deleted_at, gone_after = +30 days }; the page is archived and stamped; audit row delete; a new version', async () => {
    const t = uniq(); const id = await mine(w.ben, t);
    const v = await ver(id);
    const r = await del(ben, id, v);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['deleted_at', 'gone_after', 'id']);
    expect(r.json.id).toBe(id);
    expect(r.json.deleted_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    expect(Date.parse(r.json.gone_after) - Date.parse(r.json.deleted_at)).toBe(30 * DAY_MS);
    const p = await row(id);
    expect(p.status).toBe('archived'); expect(p.deleted_at).toBeInstanceOf(Date); expect(p.version).toBe(v + 1);
    expect(Math.abs(p.deleted_at.getTime() - Date.parse(r.json.deleted_at))).toBeLessThan(1000);
    const a = await audits(id, 'delete');
    expect(a).toHaveLength(1); expect(a[0].user_id).toBe(w.ben); expect(a[0].place).toBe('mine');
    expect(JSON.stringify(a[0])).not.toContain(t);
  });

  it('disappears at once from the page read, the place list and its counts, home recent pages, and the expired list', async () => {
    const t = uniq(); const keep = await mine(w.ben, uniq()); const id = await mine(w.ben, t, 'x', { review_by: '2001-01-01' });
    expect((await ben.get(`/api/pages/${id}`)).status).toBe(200);
    const before = (await ben.get('/api/places/mine/pages?limit=100')).json;
    expect(before.items.map((i: any) => i.id)).toContain(id);
    const start0 = (await ben.get('/api/start')).json;
    expect(start0.expired_pages.items.map((i: any) => i.id)).toContain(id);
    expect((await del(ben, id, await ver(id))).status).toBe(200);
    expect((await ben.get(`/api/pages/${id}`)).status).toBe(404);
    const after = (await ben.get('/api/places/mine/pages?limit=100')).json;
    expect(after.items.map((i: any) => i.id)).not.toContain(id);
    expect(after.items.map((i: any) => i.id)).toContain(keep);
    expect(after.counts.all).toBe(before.counts.all - 1); expect(after.total).toBe(before.total - 1);
    expect((await ben.get(`/api/places/mine/pages?q=${t}`)).json.items).toEqual([]);
    const start = (await ben.get('/api/start')).json;
    expect(start.recent_pages.map((i: any) => i.id)).not.toContain(id);
    expect(start.expired_pages.items.map((i: any) => i.id)).not.toContain(id);
    expect(start.expired_pages.total).toBe(start0.expired_pages.total - 1);
  });

  it('links to it become unresolved, and it drops out of linked_from of what it linked to', async () => {
    const target = await mine(w.ben, uniq()); const tt = (await db.admin.query('select title from nyx.pages where id=$1', [target])).rows[0].title;
    const reader = await mine(w.ben, uniq(), `see [[${tt}]]`);
    expect((await ben.get(`/api/pages/${reader}`)).json.links).toEqual([{ raw: tt, id: target }]);
    const rt = (await db.admin.query('select title from nyx.pages where id=$1', [reader])).rows[0].title;
    const other = await mine(w.ben, uniq(), `back to [[${rt}]]`);
    expect((await ben.get(`/api/pages/${reader}`)).json.linked_from.map((x: any) => x.id)).toContain(other);
    expect((await ben.get(`/api/pages/${target}`)).json.linked_from.map((x: any) => x.id)).toEqual([reader]);
    await del(ben, target, await ver(target));
    expect((await ben.get(`/api/pages/${reader}`)).json.links).toEqual([]);
    await del(ben, other, await ver(other));
    expect((await ben.get(`/api/pages/${reader}`)).json.linked_from).toEqual([]);
  });

  it('nyx_search and nyx_open never return it (by words, by id, by title); nyx_remember list leaves it out', async () => {
    const t = uniq(); const id = await mine(w.ben, t, `${t} unique`);
    const c = await connect('ben');
    expect((await tool(c, 'nyx_search', { q: t })).text).toContain(id);
    expect((await tool(c, 'nyx_open', { id })).text).toContain(t);
    await del(ben, id, await ver(id));
    expect((await tool(c, 'nyx_search', { q: t })).text).toBe('Nyx has nothing on this');
    expect((await tool(c, 'nyx_open', { id })).text).toBe('Nyx has nothing on this');
    expect((await tool(c, 'nyx_open', { title: t })).text).toBe('Nyx has nothing on this');
    expect((await tool(c, 'nyx_remember', { action: 'list' })).text).not.toContain(id);
    expect((await tool(c, 'nyx_remember', { action: 'export' })).text).not.toContain(t);
  });

  it('a page archived by the old MCP delete is still opened by id with "Status: archived" (only deleted pages are hidden)', async () => {
    const t = uniq(); const id = await mine(w.ben, t);
    const c = await connect('ben');
    expect((await tool(c, 'nyx_remember', { action: 'delete', id })).text).toMatch(/Archived/);
    expect((await tool(c, 'nyx_open', { id })).text).toContain('Status: archived');
    expect((await row(id)).deleted_at).toBeNull();
    expect((await del(ben, id, await ver(id))).status).toBe(404); // not shown by the web, so not deletable from it
  });

  it('a repeat on an already-deleted page is 200 with the same body, even with an old base_version, and writes nothing more', async () => {
    const id = await mine(w.ben, uniq()); const v = await ver(id);
    const first = await del(ben, id, v);
    const again = await del(ben, id, v);
    const later = await del(ben, id, v + 5);
    expect(again.status).toBe(200); expect(again.json).toEqual(first.json); expect(later.json).toEqual(first.json);
    expect(await audits(id, 'delete')).toHaveLength(1);
    expect((await row(id)).version).toBe(v + 1);
  });

  it('a Team or Company page is 403 not_yours and stays as it was', async () => {
    const tp = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: uniq(), body: 'x' });
    const cp = await addPage(db, { place: 'company', owner: w.ana, title: uniq(), body: 'x' });
    for (const [who, id] of [[ana, tp], [ben, tp], [ana, cp], [cleo, cp]] as [Client, string][]) {
      const r = await del(who, id, await ver(id));
      expect(r.status).toBe(403); expect(r.json.error.code).toBe('not_yours');
      expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
    }
    expect(await audits(tp, 'delete')).toHaveLength(0);
  });

  it('another person\'s Mine page, a missing id, a bad id and a brief are all 404 not_found, never 403; nothing changes', async () => {
    const theirs = await mine(w.cleo, uniq());
    const brief = (await db.admin.query(
      "insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine', $1, 'B', 'brief', 'arrived') returning id", [w.ben])).rows[0].id as string;
    for (const [who, id] of [[ben, theirs], [ana, theirs], [ben, '00000000-0000-0000-0000-000000000001'], [ben, 'not-a-uuid'], [ben, brief]] as [Client, string][]) {
      const r = await del(who, id, 1);
      expect(r.status, id).toBe(404); expect(r.json.error.code).toBe('not_found');
    }
    expect(await row(theirs)).toMatchObject({ status: 'current', deleted_at: null });
    expect(await row(brief)).toMatchObject({ status: 'current', deleted_at: null });
  });

  it('a stale base_version is the 409 conflict body and nothing is deleted', async () => {
    const id = await mine(w.ben, uniq()); const v = await ver(id);
    await db.admin.query("update nyx.pages set body = 'changed' where id = $1", [id]);
    const r = await del(ben, id, v);
    expect(r.status).toBe(409); expect(r.json.error.code).toBe('version_conflict');
    expect(r.json.error.current_version).toBe(v + 1); expect(r.json.error.current.id).toBe(id);
    expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
    expect((await del(ben, id, v + 1)).status).toBe(200);
  });

  it('a missing or non-number base_version is 422 with bad_format on base_version', async () => {
    const id = await mine(w.ben, uniq());
    for (const v of [null, '', 'abc', '1.5', '0', '-1', '1e3', '99999999999'] as const) {
      const r = await del(ben, id, v);
      expect(r.status, String(v)).toBe(422);
      expect(r.json.error.fields).toEqual([{ field: 'base_version', code: 'bad_format', message: expect.any(String) }]);
    }
    expect((await r422(ben, id)).status).toBe(422);
    expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
  });
  const r422 = (c: Client, id: string) => c.del(`/api/pages/${id}?base_version=1&base_version=x`);

  it('needs the cookie session and the site Origin; a bearer is refused', async () => {
    const id = await mine(w.ben, uniq()); const v = await ver(id);
    expect((await ben.del(`/api/pages/${id}?base_version=${v}`, { origin: 'https://evil.example.com' })).json.error.code).toBe('bad_origin');
    expect((await ben.del(`/api/pages/${id}?base_version=${v}`, { origin: null })).status).toBe(403);
    expect((await ben.del(`/api/pages/${id}?base_version=${v}`, { noCookie: true })).status).toBe(401);
    const token = (await (await fetch(`${api.base}/dev/token?user=ben`)).json()).token as string;
    expect((await ben.del(`/api/pages/${id}?base_version=${v}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
    expect(uuid(id)).toBe(true);
  });

  it('the database refuses deleted_at on a page that is not archived', async () => {
    const id = await mine(w.ben, uniq());
    await expect(db.admin.query('update nyx.pages set deleted_at = now() where id = $1', [id])).rejects.toThrow(/pages_deleted_is_archived/);
  });
});

describe('PUT /api/pages/:id review_by', () => {
  it('null clears the date without a new version; "" is 422 bad_format; leaving it out leaves the date alone', async () => {
    const id = await mine(w.ben, uniq(), 'b', { review_by: '2031-03-03' });
    const v = await ver(id);
    const out = await ben.put(`/api/pages/${id}`, { base_version: v, one_line: 'new line' });
    expect(out.status).toBe(200);
    expect((await db.admin.query('select review_by from nyx.pages where id=$1', [id])).rows[0].review_by).toBe('2031-03-03');
    const v2 = await ver(id);
    const bad = await ben.put(`/api/pages/${id}`, { base_version: v2, review_by: '' });
    expect(bad.status).toBe(422);
    expect(bad.json.error.fields).toEqual([{ field: 'review_by', code: 'bad_format', message: expect.any(String) }]);
    const r = await ben.put(`/api/pages/${id}`, { base_version: v2, review_by: null });
    expect(r.status).toBe(200); expect(r.json.page.review).toBeNull();
    expect((await db.admin.query('select review_by from nyx.pages where id=$1', [id])).rows[0].review_by).toBeNull();
    expect(await ver(id)).toBe(v2);
  });
});

describe('restore by id: POST /api/pages/:id/restore and nyx_remember bring_back + page_id', () => {
  const restore = (c: Client, id: string) => c.post(`/api/pages/${id}/restore`);
  it('the owner gets the page back exactly as it was, as a new version, logged restore; text is not changed', async () => {
    const t = uniq(); const id = await mine(w.ben, t, 'my words');
    const v = await ver(id); await del(ben, id, v);
    const r = await restore(ben, id);
    expect(r.status).toBe(200);
    expect(r.json.restored_at).toMatch(/Z$/);
    expect(r.json.page).toMatchObject({ id, title: t, body: 'my words', status: 'current' });
    expect(r.json.page.version).toBe(v + 2); // delete was v+1, restore is v+2
    expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
    expect(await audits(id, 'restore')).toHaveLength(1);
    expect((await ben.get('/api/start')).json.recent_pages.map((i: any) => i.id)).toContain(id);
    expect((await ben.get(`/api/places/mine/pages?q=${t}`)).json.items.map((i: any) => i.id)).toEqual([id]);
  });
  it('works with an empty body, with no content-type, and needs the Origin and the cookie', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    expect((await ben.req('POST', `/api/pages/${id}/restore`, undefined, { origin: null })).status).toBe(403);
    expect((await ben.req('POST', `/api/pages/${id}/restore`, undefined, { noCookie: true })).status).toBe(401);
    expect((await ben.req('POST', `/api/pages/${id}/restore`)).status).toBe(200);
  });
  it('404 for no such page, a bad id, someone else\'s page, a team page, and a brief; nothing changes', async () => {
    const theirs = await mine(w.cleo, uniq()); await db.admin.query("update nyx.pages set status='archived', deleted_at=now() where id=$1", [theirs]);
    const tp = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: uniq(), body: 'x' });
    for (const id of [theirs, '00000000-0000-0000-0000-000000000001', 'nope', tp]) expect((await restore(ben, id)).status, id).toBe(404);
    expect((await row(theirs)).deleted_at).not.toBeNull();
  });
  it('409 not_deleted for a current page and for one archived another way', async () => {
    const cur = await mine(w.ben, uniq());
    const r = await restore(ben, cur);
    expect(r.status).toBe(409); expect(r.json.error.code).toBe('not_deleted');
    const arch = await mine(w.ben, uniq()); await db.admin.query("update nyx.pages set status='archived' where id=$1", [arch]);
    expect((await restore(ben, arch)).json.error.code).toBe('not_deleted');
    expect((await row(arch)).status).toBe('archived');
  });
  it('past 30 days but not yet purged is 404 (no 410, no timing); at 29 days it still works; a purged page is 404', async () => {
    const late = await mine(w.ben, uniq()); await del(ben, late, await ver(late)); await backdate(late, 31);
    expect((await restore(ben, late)).status).toBe(404);
    expect((await row(late)).deleted_at).not.toBeNull();
    const ok = await mine(w.ben, uniq()); await del(ben, ok, await ver(ok)); await backdate(ok, 29);
    expect((await restore(ben, ok)).status).toBe(200);
    await purgeAt(Date.now());
    expect((await restore(ben, late)).status).toBe(404);
  });
  it('MCP: bring_back + page_id restores as it was; text with it is a new version after; same refusals in words', async () => {
    const c = await connect('ben');
    const t = uniq(); const a = await mine(w.ben, t, 'orig'); await del(ben, a, await ver(a));
    const r1 = await tool(c, 'nyx_remember', { action: 'create', bring_back: true, page_id: a });
    expect(r1.isError).toBe(false); expect(r1.text).toMatch(/Brought back .* as it was/);
    expect((await ben.get(`/api/pages/${a}`)).json.body).toBe('orig');
    expect(await audits(a, 'restore')).toHaveLength(1);
    const b = await mine(w.ben, uniq(), 'orig2'); const vb = await ver(b); await del(ben, b, vb);
    const r2 = await tool(c, 'nyx_remember', { action: 'create', bring_back: true, page_id: b, body: 'edited after' });
    expect(r2.text).toMatch(/with the new text/);
    expect(await row(b)).toMatchObject({ status: 'current', deleted_at: null, version: vb + 3 }); // delete, restore, edit
    expect((await ben.get(`/api/pages/${b}`)).json.body).toBe('edited after');
    expect((await tool(c, 'nyx_remember', { action: 'create', bring_back: true, page_id: a })).text).toBe('That page is not deleted.');
    const theirs = await mine(w.cleo, uniq()); await db.admin.query("update nyx.pages set status='archived', deleted_at=now() where id=$1", [theirs]);
    expect((await tool(c, 'nyx_remember', { action: 'create', bring_back: true, page_id: theirs })).text).toMatch(/No deleted page of yours/);
    const late = await mine(w.ben, uniq()); await del(ben, late, await ver(late)); await backdate(late, 31);
    expect((await tool(c, 'nyx_remember', { action: 'create', bring_back: true, page_id: late })).text).toMatch(/No deleted page of yours/);
    const nb = await tool(c, 'nyx_remember', { action: 'create', page_id: late, title: 'x' });
    expect(nb.isError).toBe(true); expect(nb.text).toMatch(/pass bring_back: true/);
  });
  it('MCP: a bad text field refuses the whole call and the page stays deleted', async () => {
    const c = await connect('ben');
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    const r = await tool(c, 'nyx_remember', { action: 'create', bring_back: true, page_id: id, review_by: 'soon' });
    expect(r.isError).toBe(true);
    expect((await row(id)).deleted_at).not.toBeNull();
  });
});

describe('bring back within 30 days', () => {
  it('nyx_remember on the same source answers as for an archived page; bring_back: true restores it, clears deleted_at, logs bring_back', async () => {
    const c = await connect('ben');
    const t = uniq();
    const made = await tool(c, 'nyx_remember', { action: 'create', title: t, body: 'first', source_kind: 'email', source_id: `bb-${t}` });
    const id = made.text.match(/Saved ([0-9a-f-]{36})/)![1];
    expect((await del(ben, id, await ver(id))).status).toBe(200);
    const no = await tool(c, 'nyx_remember', { action: 'create', title: t, body: 'again', source_kind: 'email', source_id: `bb-${t}` });
    expect(no.isError).toBe(true);
    expect(no.text).toMatch(/archived on \d{4}-\d\d-\d\d; pass bring_back: true to restore it/);
    expect((await row(id)).deleted_at).not.toBeNull();
    const back = await tool(c, 'nyx_remember', { action: 'create', title: t, body: 'revived', source_kind: 'email', source_id: `bb-${t}`, bring_back: true });
    expect(back.isError).toBe(false); expect(back.text).toMatch(/Brought back/);
    expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
    expect((await ben.get(`/api/pages/${id}`)).json.body).toBe('revived');
    expect(await audits(id, 'bring_back')).toHaveLength(1);
    expect((await tool(c, 'nyx_search', { q: t })).text).toContain(id);
    expect((await ben.get('/api/start')).json.recent_pages.map((i: any) => i.id)).toContain(id);
  });
  it('save_run leaves a deleted page alone ("archived, left alone")', async () => {
    const c = await connect('ben'); const t = uniq();
    await tool(c, 'nyx_remember', { action: 'create', title: t, body: 'first', source_kind: 'email', source_id: `sr-${t}` });
    const id = (await db.admin.query('select id from nyx.pages where source_id = $1', [`sr-${t}`])).rows[0].id as string;
    await del(ben, id, await ver(id));
    const r = await tool(c, 'nyx_remember', { action: 'save_run', run_id: `r-${t}`, pages: [{ title: t, body: 'NEW', source_kind: 'email', source_id: `sr-${t}` }], brief: { title: `B${t}`, state: 'arrived' } });
    expect(r.text).toMatch(/archived, left alone: 1/);
    expect((await row(id)).deleted_at).not.toBeNull();
  });
});

describe('the purge after 30 days (fake clock)', () => {
  it('removes only pages deleted more than 30 days before the clock; nothing before', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    const deletedAt = (await row(id)).deleted_at as Date;
    await purgeAt(Date.now()); // clear anything older that earlier tests left
    const clock = new FakeClock(deletedAt.getTime());
    expect(await purgeAt(clock.now())).toBe(0);
    clock.set(deletedAt.getTime() + 30 * DAY_MS - 60_000);
    expect(await purgeAt(clock.now())).toBe(0);
    expect(await row(id)).toBeTruthy();
    clock.set(deletedAt.getTime() + 30 * DAY_MS + 60_000);
    expect(await purgeAt(clock.now())).toBeGreaterThanOrEqual(1);
    expect(await row(id)).toBeUndefined();
  });

  it('takes its versions, proposals about it, embeddings (when the table exists) and its title in a stored run; keeps one purged audit row with the id only', async () => {
    await db.admin.query(`create table if not exists nyx.page_embeddings (page_id uuid primary key references nyx.pages (id), page_version int not null default 1)`);
    await db.admin.query('alter table nyx.page_embeddings owner to nyx_owner'); // as a migration would make it
    const c = await connect('ben'); const t = uniq();
    // a page saved by a run, so the run's stored answer names its title
    await tool(c, 'nyx_remember', { action: 'save_run', run_id: 'purge-run-1', pages: [{ title: t, body: `${t} secret text`, source_kind: 'email', source_id: `p-${t}` }], brief: { title: 'Brief of the day', state: 'arrived' } });
    const id = (await db.admin.query('select id from nyx.pages where source_id = $1', [`p-${t}`])).rows[0].id as string;
    await db.admin.query("update nyx.pages set body = body || ' more' where id = $1", [id]); // a second version
    // With pgvector the real table (migration 013) is there, and needs its own columns; without it the stand-in above is used.
    const real = (await db.admin.query("select 1 from information_schema.columns where table_schema = 'nyx' and table_name = 'page_embeddings' and column_name = 'embedding'")).rows.length > 0;
    await db.admin.query(real ? "insert into nyx.page_embeddings (page_id, page_version, model, dim, embedding) values ($1, 1, 'm@x', 768, array_fill(0.5::real, array[768])::public.vector)" : 'insert into nyx.page_embeddings (page_id) values ($1)', [id]);
    await db.admin.query("insert into nyx.proposals (page_id, place, base_version, reason, source, source_date, proposer) values ($1, 'company', 1, 'r', 's', '2001-01-01', $2)", [id, w.ana]);
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id = $1', [id])).rows[0].n).toBe(2);
    expect(JSON.stringify((await db.admin.query('select result from nyx.runs where run_id = $1', ['purge-run-1'])).rows[0].result)).toContain(t);
    await del(ben, id, await ver(id));
    const clock = new FakeClock(Date.now() + 31 * DAY_MS);
    await purgeAt(clock.now());
    for (const tbl of ['pages', 'page_versions', 'page_embeddings', 'proposals']) {
      const col = tbl === 'pages' ? 'id' : 'page_id';
      expect((await db.admin.query(`select count(*)::int n from nyx.${tbl} where ${col} = $1`, [id])).rows[0].n, tbl).toBe(0);
    }
    const run = (await db.admin.query('select result from nyx.runs where run_id = $1', ['purge-run-1'])).rows[0].result;
    expect(JSON.stringify(run)).not.toContain(t); expect(run.pages).toEqual([]);
    const aud = (await db.admin.query('select * from nyx.audit_log where page_id = $1 order by id', [id])).rows;
    const purged = aud.filter((a) => a.action === 'purged');
    expect(purged).toHaveLength(1);
    expect(purged[0]).toMatchObject({ page_id: id, detail: {}, place: null, proposal_id: null });
    expect(JSON.stringify(aud)).not.toContain(t); // nothing in the audit names the title or the text
    expect(JSON.stringify(aud)).not.toContain('secret text');
  });

  it('never purges a page archived another way, nor a shared page, however old', async () => {
    const c = await connect('ben');
    const arch = await mine(w.ben, uniq()); await tool(c, 'nyx_remember', { action: 'delete', id: arch });
    const shared = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: uniq(), body: 'x' });
    await db.admin.query("update nyx.pages set status = 'archived', deleted_at = '2001-01-01' where id = $1", [shared]);
    const cur = await mine(w.ben, uniq());
    await purgeAt(Date.now() + 400 * DAY_MS);
    for (const id of [arch, shared, cur]) expect(await row(id), id).toBeTruthy();
    expect((await row(arch)).deleted_at).toBeNull();
  });

  it('frees the source slot: the same source saves a fresh page afterwards', async () => {
    const c = await connect('ben'); const t = uniq();
    await tool(c, 'nyx_remember', { action: 'create', title: t, body: 'a', source_kind: 'email', source_id: `s-${t}` });
    const id = (await db.admin.query('select id from nyx.pages where source_id = $1', [`s-${t}`])).rows[0].id as string;
    await del(ben, id, await ver(id));
    await purgeAt(Date.now() + 31 * DAY_MS);
    const r = await tool(c, 'nyx_remember', { action: 'create', title: t, body: 'b', source_kind: 'email', source_id: `s-${t}` });
    expect(r.isError).toBe(false); expect(r.text).toMatch(/^Saved /);
  });

  it('the admin command purge-deleted does the same with its clock, and audits the run', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    expect(await runAdmin(db.admin, ['purge-deleted'], { clock: new FakeClock(Date.now() + 29 * DAY_MS) })).toMatch(/removed 0 /);
    expect(await row(id)).toBeTruthy();
    const out = await runAdmin(db.admin, ['purge-deleted'], { clock: new FakeClock(Date.now() + 31 * DAY_MS) });
    expect(out).toMatch(/removed [1-9]\d* deleted page/);
    expect(await row(id)).toBeUndefined();
    const a = (await db.admin.query("select detail from nyx.audit_log where action = 'admin_purge_deleted' order by id desc limit 1")).rows[0];
    expect(a.detail.pages).toBeGreaterThanOrEqual(1);
  });

  it('the in-process timer runs at start and on every tick, on the database clock (30 days back from its now)', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    const timer = startPurgeTimer(db.app, 40);
    try {
      await timer.ran;
      expect(await row(id)).toBeTruthy(); // fresh: not due
      await backdate(id, 29);
      await new Promise((r) => setTimeout(r, 150));
      expect(await row(id)).toBeTruthy();
      await backdate(id, 31);
      for (let i = 0; i < 100 && (await row(id)); i++) await new Promise((r) => setTimeout(r, 30));
      expect(await row(id)).toBeUndefined();
    } finally { timer.stop(); }
  });

  it('S1: nyx_app cannot pick a cutoff: the (before) form is owner-only, and the no-argument form uses the database clock', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    await expect(db.app.query("select nyx.purge_deleted('infinity')")).rejects.toThrow(/permission denied/);
    expect(await purgeDeleted(db.app)).toBe(0);
    expect(await row(id)).toBeTruthy(); // deleted seconds ago: still there
    await backdate(id, 31);
    expect(await purgeDeleted(db.app)).toBeGreaterThanOrEqual(1);
    expect(await row(id)).toBeUndefined();
  });

  it('S2: two purges at the same moment: one removes the page, the other finds nothing, and the audit has one purged row', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    const cutoff = new Date(Date.now() + DAY_MS);
    const A = await db.admin.connect(); const B = await db.admin.connect();
    try {
      await A.query('begin');
      const na = (await A.query('select nyx.purge_deleted($1) as n', [cutoff])).rows[0].n;
      const pb = B.query('select nyx.purge_deleted($1) as n', [cutoff]);
      await new Promise((r) => setTimeout(r, 400));
      await A.query('commit');
      const nb = (await pb).rows[0].n;
      expect(na).toBeGreaterThanOrEqual(1); expect(nb).toBe(0);
    } finally { A.release(); B.release(); }
    expect(await audits(id, 'purged')).toHaveLength(1);
  });

  const appTx = async <T>(userId: string, fn: (c: any) => Promise<T>) => {
    const c = await db.app.connect();
    await c.query('begin'); await c.query("select set_config('nyx.user_id', $1, true)", [userId]);
    return { c, out: await fn(c), commit: async () => { await c.query('commit'); c.release(); } };
  };
  it('S3: a restore holding the page when the purge arrives wins: the page and its versions stay, nothing is purged', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    await backdate(id, 29);
    const versions = async () => (await db.admin.query('select count(*)::int n from nyx.page_versions where page_id = $1', [id])).rows[0].n as number;
    const before = await versions();
    const t = await appTx(w.ben, (c) => restoreDeleted(c, w.ben, id));
    if (t.out !== 'restored') { await t.c.query('rollback'); t.c.release(); }
    expect(t.out).toBe('restored');
    const purge = purgeAt(Date.now() + 3 * DAY_MS); // blocks on the row lock
    await new Promise((r) => setTimeout(r, 400));
    await t.commit();
    expect(await purge).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'current', deleted_at: null });
    expect(await versions()).toBe(before + 1);
    expect(await audits(id, 'purged')).toHaveLength(0);
  });
  it('S3: a purge holding the page when the restore arrives wins: the restore finds nothing', async () => {
    const id = await mine(w.ben, uniq()); await del(ben, id, await ver(id));
    await backdate(id, 29);
    const A = await db.admin.connect();
    let outcome: Promise<string>;
    try {
      await A.query('begin');
      expect((await A.query('select nyx.purge_deleted($1) as n', [new Date(Date.now() - 27 * DAY_MS)])).rows[0].n).toBeGreaterThanOrEqual(1);
      outcome = withUser(db.app, w.ben, (c) => restoreDeleted(c, w.ben, id)); // blocks on the lock
      await new Promise((r) => setTimeout(r, 400));
      await A.query('commit');
    } finally { A.release(); }
    expect(await outcome).toBe('not_found');
    expect(await row(id)).toBeUndefined();
  });

  it('S4: two DELETEs at the same moment: both 200, the same body, one audit row', async () => {
    const id = await mine(w.ben, uniq()); const v = await ver(id);
    const L = await db.admin.connect();
    try {
      await L.query('begin'); await L.query('select 1 from nyx.pages where id = $1 for update', [id]);
      const a = del(ben, id, v); const b = del(ben, id, v);
      await new Promise((r) => setTimeout(r, 500));
      await L.query('commit');
      const [x, y] = await Promise.all([a, b]);
      expect([x.status, y.status]).toEqual([200, 200]);
      expect(x.json).toEqual(y.json);
    } finally { L.release(); }
    expect(await audits(id, 'delete')).toHaveLength(1);
  });

  it('nyx_app cannot delete a page or a version itself, only call the purge', async () => {
    await expect(db.app.query("delete from nyx.pages where id = '00000000-0000-0000-0000-000000000001'")).rejects.toThrow(/permission denied/);
    await expect(db.app.query('delete from nyx.page_versions')).rejects.toThrow(/permission denied/);
  });
});
