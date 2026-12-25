import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addPage, as, createTestDb, seedWorld, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { summaryOf, whatChanged } from '../src/history.ts';
import { withUser } from '../src/db.ts';

// Page History: GET /api/pages/:id/versions, GET /api/pages/:id/versions/:n?compare=m, POST /api/pages/:id/versions/:n/bring-back,
// brought_back_from on a suggestion, and the rules under them (who may see, who may bring back, what is recorded and by whom).
let db: TestDb; let w: World; let api: Api;
let ana: Client; let ben: Client; let cleo: Client; let gus: Client; let out: Client;
let gusId: string; let n = 0;
const mcps: McpClient[] = [];

beforeAll(async () => {
  db = await createTestDb({ fakeNow: false }); w = await seedWorld(db); api = await startApi(db);
  gusId = (await db.admin.query("insert into nyx.users (handle, display_name) values ('gus','Gus') returning id")).rows[0].id;
  await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, gusId]);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
  gus = await new Client(api).signIn('gus'); out = new Client(api);
});
afterAll(async () => { for (const c of mcps) await c.close().catch(() => {}); await api.close(); await db.drop(); });

const SRC = { text: 'Finance meeting', date: PAST2 };
const uniq = () => `Zq${++n}wx${Math.random().toString(36).slice(2, 8)}`;
const page = async (c: Client, id: string) => (await c.get(`/api/pages/${id}`)).json;
const list = async (c: Client, id: string, q = '') => { const r = await c.get(`/api/pages/${id}/versions${q}`); expect(r.status, JSON.stringify(r.json)).toBe(200); return r.json; };
const bring = (c: Client, id: string, v: number | string, base: unknown) => c.post(`/api/pages/${id}/versions/${v}/bring-back`, base === undefined ? {} : { base_version: base });
/** A Mine page of the caller's through the API (so its versions say web), with one more version per body given after the first. */
async function mineWith(c: Client, bodies: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const r = await c.post('/api/pages', { title: uniq(), one_line: 'one', body: bodies[0], ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.page.id as string; let version = r.json.page.version as number;
  for (const b of bodies.slice(1)) {
    const u = await c.put(`/api/pages/${id}`, { base_version: version, body: b });
    expect(u.status, JSON.stringify(u.json)).toBe(200); version = u.json.page.version;
  }
  return id;
}
/** A team page (Atlas) owned by gus, with versions made the way a person makes them: suggestions approved by ana, at once. */
async function teamWith(bodies: string[], o: { owner?: string; place?: 'team' | 'company' } = {}): Promise<string> {
  const place = o.place ?? 'team';
  const id = await addPage(db, { place, owner: o.owner ?? gusId, team: place === 'team' ? w.atlas : null, title: uniq(), one_line: 'old one line', body: bodies[0], aliases: ['alias'] });
  for (const b of bodies.slice(1)) {
    const v = (await page(ana, id)).version;
    const r = await ana.post('/api/proposals', { page_id: id, base_version: v, changes: { body: b }, reason: 'r', source: SRC, approve_now: true });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
  }
  return id;
}
const versionRow = async (id: string, v: number) => (await db.admin.query('select * from nyx.page_versions where page_id = $1 and version = $2', [id, v])).rows[0];
const auditOf = async (id: string, action: string) => (await db.admin.query('select * from nyx.audit_log where page_id = $1 and action = $2 order by id', [id, action])).rows;
const mcpTool = async (user: string, name: string, args: Record<string, unknown>) => {
  const token = (await (await fetch(`${api.base}/dev/token?user=${user}`)).json()).token as string;
  const c = new McpClient({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  mcps.push(c);
  const r: any = await c.callTool({ name, arguments: args });
  return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError };
};

describe('GET /api/pages/:id/versions: the shape', () => {
  it('newest first: current_version, total, and each row exactly as the contract says; the first is a create, the rest edits, all via web', async () => {
    const id = await mineWith(ben, ['Line one.\n', 'Line one.\nLine two.\n', 'Line one.\nLine two.\nLine three.\n']);
    const r = await ben.get(`/api/pages/${id}/versions`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(Object.keys(r.json).sort()).toEqual(['current_version', 'items', 'next_cursor', 'total']);
    expect(r.json).toMatchObject({ current_version: 3, total: 3, next_cursor: null });
    expect(r.json.items.map((i: any) => i.version)).toEqual([3, 2, 1]);
    for (const i of r.json.items) {
      expect(Object.keys(i).sort()).toEqual(['approved_by', 'at', 'brought_back_from', 'by', 'kind', 'self_approved', 'suggested_by', 'summary', 'version', 'via', 'what_changed']);
      expect(i.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      expect(i.by).toEqual({ id: w.ben, display_name: 'Ben', is_me: true });
      expect(i).toMatchObject({ via: 'web', suggested_by: null, approved_by: null, self_approved: false, brought_back_from: null });
    }
    expect(r.json.items.map((i: any) => i.kind)).toEqual(['edit', 'edit', 'create']);
    expect(r.json.items[0].what_changed).toEqual({ fields: ['body'], added_lines: 1, removed_lines: 0 });
    expect(r.json.items[2].what_changed).toEqual({ fields: [], added_lines: 1, removed_lines: 0 });
    expect(r.json.items[0].summary).toBe('Changed 1 line of the body');
    expect(r.json.items[2].summary).toBe('Wrote the first version');
  });
  it('names what changed without quoting the page: the summary never contains page text, and nothing but ids, names, words and counts is in a row', async () => {
    const secret = `ZzSecret${uniq()}`;
    const r0 = await ben.post('/api/pages', { title: `${secret} title`, one_line: `${secret} one`, body: `${secret} body\n`, aliases: [`${secret} alias`], source: { text: `${secret} source`, date: PAST2 } });
    const id = r0.json.page.id as string;
    const r1 = await ben.put(`/api/pages/${id}`, { base_version: 1, title: `${secret} title 2`, one_line: `${secret} one 2`, body: `${secret} body\n${secret} more\n${secret} more2\n`, aliases: [`${secret} alias 2`], source: { text: `${secret} source 2`, date: PAST2 }, review_by: '2999-01-01' });
    expect(r1.status).toBe(200);
    const l = await list(ben, id);
    const text = JSON.stringify(l.items.map((i: any) => ({ s: i.summary, w: i.what_changed })));
    expect(text).not.toContain(secret);
    expect(l.items[0].summary).toBe('Changed the title, the one line, the other names, the source, the review date and 2 lines of the body');
    expect(l.items[0].what_changed.fields).toEqual(['title', 'one_line', 'aliases', 'source', 'review_by', 'body']);
    // the words come from kinds and counts only
    expect(summaryOf('edit', { w: { fields: ['title'], added_lines: 0, removed_lines: 0, large: false }, from: null, deleted: false })).toBe('Changed the title');
    expect(summaryOf('edit', { w: { fields: ['body'], added_lines: 3, removed_lines: 1, large: true }, from: null, deleted: false })).toBe('Changed the body');
    expect(summaryOf('edit', { w: { fields: [], added_lines: 0, removed_lines: 0, large: false }, from: null, deleted: false })).toBe('Saved a new version');
    expect(summaryOf('bring_back', { w: { fields: ['body'], added_lines: 1, removed_lines: 1, large: false }, from: 4, deleted: false })).toBe('Brought back version 4');
    expect(whatChanged(null, { body: 'a\nb\n' })).toEqual({ fields: [], added_lines: 2, removed_lines: 0, large: false });
  });
});

describe('who may see a page\'s history: whoever can read the page', () => {
  it('somebody else\'s Mine page: 404 on all three routes (and the same answer as for no page at all)', async () => {
    const id = await mineWith(ben, ['Mine.\n', 'Mine.\nMore.\n']);
    for (const c of [ana, cleo]) {
      expect((await c.get(`/api/pages/${id}/versions`)).status).toBe(404);
      expect((await c.get(`/api/pages/${id}/versions/1`)).status).toBe(404);
      expect((await bring(c, id, 1, 2)).status).toBe(404);
    }
    const none = await cleo.get('/api/pages/00000000-0000-4000-8000-0000000000aa/versions');
    const other = await cleo.get(`/api/pages/${id}/versions`);
    expect(other.status).toBe(none.status); expect(other.json).toEqual(none.json);
    expect((await page(ben, id)).version).toBe(2); // nothing was changed by the refused tries
  });
  it('a team page: a member reads it, an outsider gets 404; a person who leaves the team stops seeing it; a company page is everyone\'s', async () => {
    const id = await teamWith(['T1.\n', 'T1.\nT2.\n']);
    expect((await ben.get(`/api/pages/${id}/versions`)).status).toBe(200);
    expect((await ben.get(`/api/pages/${id}/versions/1`)).status).toBe(200);
    for (const p of ['', '/1']) expect((await cleo.get(`/api/pages/${id}/versions${p}`)).status).toBe(404);
    expect((await bring(cleo, id, 1, 2)).status).toBe(404);
    const co = await teamWith(['C1.\n', 'C1.\nC2.\n'], { place: 'company' });
    expect((await cleo.get(`/api/pages/${co}/versions`)).status).toBe(200);
    await db.admin.query('delete from nyx.team_members where team_id = $1 and user_id = $2', [w.atlas, gusId]);
    try {
      expect((await gus.get(`/api/pages/${id}/versions`)).status).toBe(404);
      expect((await gus.get(`/api/pages/${id}/versions/1`)).status).toBe(404);
      expect((await bring(gus, id, 1, 2)).status).toBe(404); // the page's own owner, who can no longer read it
    } finally {
      await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, gusId]);
    }
  });
  it('a deleted page, an archived page, a brief, a malformed id and an unknown one: 404 on all three, even for the owner', async () => {
    const id = await mineWith(ben, ['D.\n', 'D.\nE.\n']);
    expect((await ben.del(`/api/pages/${id}?base_version=2`)).status).toBe(200);
    const archived = await addPage(db, { place: 'mine', owner: w.ben, title: uniq(), body: 'a' });
    await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [archived]);
    const brief = (await db.admin.query("insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine', $1, $2, 'brief', 'arrived') returning id", [w.ben, uniq()])).rows[0].id;
    for (const gone of [id, archived, brief, 'not-a-uuid', '00000000-0000-4000-8000-000000000009']) {
      expect((await ben.get(`/api/pages/${gone}/versions`)).status, gone).toBe(404);
      expect((await ben.get(`/api/pages/${gone}/versions/1`)).status, gone).toBe(404);
      expect((await bring(ben, gone, 1, 1)).status, gone).toBe(404);
    }
    // and back again when it is restored
    expect((await ben.post(`/api/pages/${id}/restore`)).status).toBe(200);
    expect((await ben.get(`/api/pages/${id}/versions`)).status).toBe(200);
  });
  it('the versions of a page are not readable by the database role either, for a page the person cannot read (the page_check_rows door is shut too)', async () => {
    const id = await mineWith(ben, ['x\n']);
    await ben.post(`/api/pages/${id}/checked`, { base_version: 1 });
    expect((await as(db, w.cleo, 'select count(*)::int n from nyx.page_versions where page_id = $1', [id])).rows[0].n).toBe(0);
    expect((await as(db, w.cleo, 'select count(*)::int n from nyx.page_check_rows($1, null, null, 10)', [id])).rows[0].n).toBe(0);
    expect((await as(db, w.cleo, 'select nyx.page_check_count($1) as n', [id])).rows[0].n).toBe(0);
    expect((await as(db, w.ben, 'select nyx.page_check_count($1) as n', [id])).rows[0].n).toBe(1);
    await expect(as(db, w.ben, 'select * from nyx.page_checks')).rejects.toThrow(/permission denied/);
  });
});

describe('POST /api/pages/:id/versions/:n/bring-back: a page of Mine', () => {
  it('200 { page, saved_at }: every field of the old version is the page again, as a new version that says what it brought back; nothing is deleted', async () => {
    const id = await mineWith(ben, ['Old words.\n'], { aliases: ['old alias'], source: { text: 'Old source', link: 'https://example.com/old', date: PAST2 } });
    const u = await ben.put(`/api/pages/${id}`, { base_version: 1, title: 'New title', one_line: 'new one', body: 'New words.\n', aliases: ['new alias'], source: { text: 'New source', date: '2003-03-03' }, review_by: '2999-01-01' });
    expect(u.status).toBe(200);
    const old = (await ben.get(`/api/pages/${id}/versions/1`)).json.version;
    const r = await bring(ben, id, 1, 2);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['page', 'saved_at']);
    expect(r.json.saved_at).toMatch(/Z$/);
    expect(r.json.page).toMatchObject({ id, version: 3, title: old.title, one_line: 'one', body: 'Old words.\n', aliases: ['old alias', 'New title'], source: { text: 'Old source', link: 'https://example.com/old', date: PAST2 }, review: null });
    expect(r.json.page.updated_by).toMatchObject({ id: w.ben, is_me: true });
    const l = await list(ben, id);
    expect(l.total).toBe(3);
    expect(l.items[0]).toMatchObject({ version: 3, kind: 'bring_back', via: 'web', summary: 'Brought back version 1', suggested_by: null, approved_by: null, self_approved: false, brought_back_from: { version: 1, at: old.at } });
    expect(l.items[0].what_changed.fields).toEqual(['title', 'one_line', 'aliases', 'source', 'review_by', 'body']);
    expect((await ben.get(`/api/pages/${id}/versions/2`)).json.version.body).toBe('New words.\n'); // the one it replaced stays
    const a = await auditOf(id, 'bring_back_version');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ user_id: w.ben, place: 'mine' });
    expect(a[0].detail).toEqual({ version: 3, from: 1, self_merge: false });
    // and again: bringing the newer version back undoes it the same way
    const again = await bring(ben, id, 2, 3);
    expect(again.status).toBe(200);
    expect(again.json.page).toMatchObject({ version: 4, body: 'New words.\n', title: 'New title' });
    expect((await list(ben, id)).items[0]).toMatchObject({ kind: 'bring_back', brought_back_from: { version: 2 } });
  });
  it('409 version_conflict with the page now when the base is stale; nothing is written', async () => {
    const id = await mineWith(ben, ['a\n', 'b\n', 'c\n']);
    const r = await bring(ben, id, 1, 2);
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 3 });
    expect(r.json.error.current).toMatchObject({ id, version: 3, body: 'c\n' });
    expect((await page(ben, id)).version).toBe(3);
    expect(await auditOf(id, 'bring_back_version')).toHaveLength(0);
  });
});

describe('POST /api/pages/:id/versions/:n/bring-back: a shared page', () => {
  it('a member who is neither the owner nor a curator: 403 not_yours; an outsider: 404', async () => {
    const id = await teamWith(['One.\n', 'One.\nTwo.\n']);
    const denied = await bring(ben, id, 1, 2);
    expect(denied.status).toBe(403); expect(denied.json.error.code).toBe('not_yours');
    expect((await page(ana, id)).version).toBe(2);
    expect((await bring(cleo, id, 1, 2)).status).toBe(404);
  });
  it('the database function itself refuses a plain member and an outsider (not only the route)', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: uniq(), body: 'A.\n' });
    await db.admin.query("update nyx.pages set body = 'B.\n' where id = $1", [id]);
    await expect(as(db, w.ben, 'select nyx.bring_back_version($1, 1, 2, current_date)', [id])).rejects.toMatchObject({ code: 'NX403' });
    await expect(as(db, w.cleo, 'select nyx.bring_back_version($1, 1, 2, current_date)', [id])).rejects.toMatchObject({ code: 'NX404' });
    await expect(as(db, null, 'select nyx.bring_back_version($1, 1, 2, current_date)', [id])).rejects.toMatchObject({ code: 'NX403' });
    await expect(as(db, w.ana, 'select nyx.bring_back_version($1, 1, 1, current_date)', [id])).rejects.toMatchObject({ code: 'NX409' });
    expect((await db.admin.query('select version from nyx.pages where id = $1', [id])).rows[0].version).toBe(2);
  });
});

describe('checks: rows of the list with no version', () => {
  it('the audit takes only the app\'s own actions, about pages the person can read, with the database\'s own instant: a forged row is refused, the real ones still go in', async () => {
    const mine = await mineWith(ben, ['x\n']);
    const atlas = await teamWith(['A.\n', 'A.\nB.\n']);
    const ins = (user: string, action: string, page: string | null, extra: { at?: string; proposal?: string } = {}) =>
      withUser(db.app, user, (c) => extra.at
        ? c.query('insert into nyx.audit_log (user_id, action, place, page_id, detail, at) values ($1, $2, $3, $4, $5, $6)', [user, action, 'team', page, '{}', extra.at])
        : c.query('insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values ($1, $2, $3, $4, $5, $6)', [user, action, 'team', page, extra.proposal ?? null, '{}']));
    for (const action of ['merge', 'check', 'bring_back_version', 'purged', 'ask', 'anything']) await expect(ins(w.ben, action, atlas), action).rejects.toThrow(/row-level security/);
    await expect(ins(w.cleo, 'read', atlas)).rejects.toThrow(/row-level security/); // a page she cannot read
    await expect(ins(w.cleo, 'read', mine)).rejects.toThrow(/row-level security/);
    await expect(ins(w.ben, 'read', atlas, { at: '2001-01-01' })).rejects.toThrow(/permission denied/);
    const prop = (await ana.post('/api/proposals', { page_id: atlas, base_version: 2, changes: { body: 'Z.\n' }, reason: 'r', source: SRC })).json.proposal.id;
    await expect(ins(w.cleo, 'propose', null, { proposal: prop })).rejects.toThrow(/row-level security/); // a proposal she cannot read
    // what the app writes still goes in
    await ins(w.ben, 'read', atlas); await ins(w.ben, 'search', null); await ins(w.ana, 'propose', atlas, { proposal: prop });
    expect((await ben.del(`/api/pages/${mine}?base_version=1`)).status).toBe(200);
    expect((await ben.post(`/api/pages/${mine}/restore`)).status).toBe(200);
    expect((await ben.post('/api/pages', { title: uniq(), one_line: 'o', body: 'b' })).status).toBe(201);
    expect((await ben.get('/api/search?q=zzzz')).status).toBe(200);
    expect((await ben.post('/api/proposals', { page_id: atlas, base_version: 2, changes: { body: 'Y.\n' }, reason: 'r', source: SRC })).status).toBe(201);
    expect((await mcpTool('ben', 'nyx_remember', { action: 'create', title: uniq(), body: 'b' })).isError).toBe(false);
    expect((await mcpTool('ben', 'nyx_search', { q: 'A' })).isError).toBe(false);
  });
});

describe('what is recorded going forward: kind and via', () => {
  it('a person writing a page of theirs cannot make a version claim to be a merge or a bring back, or name who suggested or approved it, or say proposal', async () => {
    const id = await mineWith(ben, ['a\n']);
    await withUser(db.app, w.ben, async (c) => {
      await c.query(`select set_config('nyx.v_kind', 'merge', true), set_config('nyx.v_via', 'proposal', true), set_config('nyx.v_suggested_by', $1, true),
                            set_config('nyx.v_approved_by', $1, true), set_config('nyx.v_self', '1', true), set_config('nyx.v_bb', '1', true), set_config('nyx.v_trusted', '1', true)`, [w.ana]);
      await c.query("update nyx.pages set body = 'b' where id = $1", [id]);
    });
    expect(await versionRow(id, 2)).toMatchObject({ kind: 'edit', via: null, suggested_by: null, approved_by: null, self_approved: false, brought_back_from: null });
    await withUser(db.app, w.ben, async (c) => {
      await c.query("select set_config('nyx.v_kind', 'import', true), set_config('nyx.v_via', 'claude', true)");
      await c.query("update nyx.pages set body = 'c' where id = $1", [id]);
    });
    expect(await versionRow(id, 3)).toMatchObject({ kind: 'import', via: 'claude' });
    await withUser(db.app, w.ben, async (c) => {
      await c.query("select set_config('nyx.v_kind', 'nonsense', true), set_config('nyx.v_via', 'carrier pigeon', true)");
      await c.query("update nyx.pages set body = 'd' where id = $1", [id]);
    });
    expect(await versionRow(id, 4)).toMatchObject({ kind: 'edit', via: null });
  });
});

describe('locks: a bring back, a merge, a delete and a restore never wait on each other in a circle', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Resolves with 'waiting' when the promise is not settled after ms. */
  const settled = <T>(p: Promise<T>, ms = 600): Promise<'waiting' | T> => Promise.race([p, sleep(ms).then(() => 'waiting' as const)]);
  /** A second connection with its own open transaction, signed in as the person. */
  async function tx(userId: string) {
    const c = await db.app.connect();
    await c.query('begin');
    await c.query("select set_config('nyx.user_id', $1, true)", [userId]);
    return { c, done: async (commit = true) => { await c.query(commit ? 'commit' : 'rollback'); c.release(); } };
  }
  it('a merge that holds the page: the bring back waits, then answers 409 on the page as the merge left it', async () => {
    const id = await teamWith(['One.\n', 'One.\nTwo.\n']);
    const p = (await ben.post('/api/proposals', { page_id: id, base_version: 2, changes: { body: 'One.\nTwo.\nThree.\n' }, reason: 'r', source: SRC })).json.proposal;
    const m = await tx(w.ana);
    try {
      await m.c.query('select nyx.merge_proposal($1, null, current_date)', [p.id]); // holds the proposal and the page row, not committed
      const waiting = bring(ana, id, 1, 2);
      expect(await settled(waiting)).toBe('waiting'); // it did not go past the lock (without the lock it would have written version 3 at once)
      await m.done();
      const r = await waiting;
      expect(r.status).toBe(409); expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 3 });
    } finally { await m.c.query('rollback').catch(() => {}); }
    expect((await db.admin.query('select version, body from nyx.pages where id = $1', [id])).rows[0]).toEqual({ version: 3, body: 'One.\nTwo.\nThree.\n' });
    expect(await auditOf(id, 'bring_back_version')).toHaveLength(0);
  });
  it('a bring back that holds the page: a delete waits, then is 409; a delete that holds it: the bring back waits, then is 404', async () => {
    const id = await mineWith(ben, ['a\n', 'b\n']);
    const b = await tx(w.ben);
    try {
      await b.c.query('select nyx.bring_back_version($1, 1, 2, current_date)', [id]);
      const del = ben.del(`/api/pages/${id}?base_version=2`);
      expect(await settled(del)).toBe('waiting');
      await b.done();
      expect((await del).status).toBe(409);
    } finally { await b.c.query('rollback').catch(() => {}); }
    const d = await tx(w.ben);
    try {
      await d.c.query("update nyx.pages set status = 'archived', deleted_at = now() where id = $1", [id]);
      const waiting = bring(ben, id, 1, 3);
      expect(await settled(waiting)).toBe('waiting'); // (it read the page as current: it waits for the lock)
      await d.done();
      expect((await waiting).status).toBe(404);
    } finally { await d.c.query('rollback').catch(() => {}); }
    expect((await ben.get(`/api/pages/${id}/versions`)).status).toBe(404);
  });
});

describe('the backfill of 030 does not believe forged audit rows', () => {
  it('an outsider\'s merge and check rows (one about a page she cannot read, naming her own proposal) make no history: not a merge, not a check, not self-approved', async () => {
    const mig = readFileSync(new URL('../migrations/030_page_history.sql', import.meta.url), 'utf8');
    const from = mig.indexOf('insert into nyx.page_checks (page_id, version, at, by_user)\nselect');
    const to = mig.indexOf('alter table nyx.page_versions alter column kind set not null;');
    expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
    const sql = mig.slice(from, to);
    const run = async () => {
      await db.admin.query('set role nyx_owner'); await db.admin.query('set search_path = nyx, pg_catalog');
      try { await db.admin.query(sql); } finally { await db.admin.query('reset role'); }
    };
    const tp = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: uniq(), one_line: 'o', body: 't' });
    const prop = (await db.admin.query("insert into nyx.proposals (place, title, body, reason, source, source_date, proposer) values ('company','x','y','r','s','2001-01-01',$1) returning id", [w.cleo])).rows[0].id;
    // the rows as a database from before 030 could hold them (written as the database owner here: since this branch, the app cannot)
    await db.admin.query("insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values ($1,'merge','team',$2,$3,$4)", [w.cleo, tp, prop, JSON.stringify({ version: 1, self_merge: true })]);
    await db.admin.query("insert into nyx.audit_log (user_id, action, place, page_id, detail) values ($1,'check','team',$2,$3)", [w.cleo, tp, JSON.stringify({ version: 1 })]);
    // a real check by a curator of the place, and one by a plain member: only the curator's is kept
    await db.admin.query("insert into nyx.audit_log (user_id, action, place, page_id, detail) values ($1,'check','team',$2,$3)", [w.ana, tp, JSON.stringify({ version: 1 })]);
    await db.admin.query("insert into nyx.audit_log (user_id, action, place, page_id, detail) values ($1,'check','team',$2,$3)", [w.ben, tp, JSON.stringify({ version: 1 })]);
    await db.admin.query('delete from nyx.page_checks where page_id = $1', [tp]);
    await run();
    expect(await versionRow(tp, 1)).toMatchObject({ kind: 'create', via: null, suggested_by: null, approved_by: null, self_approved: false });
    const checks = (await db.admin.query('select by_user from nyx.page_checks where page_id = $1', [tp])).rows.map((r) => r.by_user);
    expect(checks).toEqual([w.ana]);
    expect((await page(ana, tp)).last_change.self_approved).toBe(false);
  });
});
