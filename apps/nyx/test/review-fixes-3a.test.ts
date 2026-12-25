import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { withUser } from '../src/db.ts';

const ROOT = join(import.meta.dirname, '..');
let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
}, 180_000);
afterAll(async () => { await api.close(); await db.drop(); });

describe('N3: the versioning-skip flag is not client-settable', () => {
  it('a session that sets nyx.checking still gets a version bump and a history row; check_page still does not bump', async () => {
    const id = (await ben.post('/api/pages', { title: 'Flag', one_line: 'f', body: 'one' })).json.page.id as string;
    await withUser(db.app, w.ben, async (c) => {
      await c.query("select set_config('nyx.checking', '1', true)");
      await c.query("update nyx.pages set body = 'two' where id = $1", [id]);
    });
    const row = (await db.admin.query('select version, body from nyx.pages where id=$1', [id])).rows[0];
    expect(row).toEqual({ version: 2, body: 'two' });
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id=$1', [id])).rows[0].n).toBe(2);
    const t = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Checkable', body: 'x' });
    const v = (await db.admin.query('select version from nyx.pages where id=$1', [t])).rows[0].version;
    expect((await ana.post(`/api/pages/${t}/checked`, { base_version: v })).status).toBe(200);
    expect((await db.admin.query('select version from nyx.pages where id=$1', [t])).rows[0].version).toBe(v);
  });
});

describe('F1: no setting can switch off versioning, not even through a definer function', () => {
  it('nyx_app sets nyx.checking, then merges a proposal: the version still bumps, history is written, a stale proposal is refused', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Flag merge', body: 'original' });
    const prop = async (body: string) => (await db.admin.query(`insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer)
      values ($1,'team',$2,1,$3,'r','s','2001-01-01',$4) returning id`, [id, w.atlas, body, w.ben])).rows[0].id as string;
    const p1 = await prop('CHANGED'); const p2 = await prop('STALE');
    await withUser(db.app, w.ana, async (c) => {
      await c.query("select set_config('nyx.checking', '1', true)");
      await c.query('select nyx.merge_proposal($1)', [p1]);
    });
    expect((await db.admin.query('select version, body from nyx.pages where id=$1', [id])).rows[0]).toEqual({ version: 2, body: 'CHANGED' });
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id=$1', [id])).rows[0].n).toBe(2);
    await expect(withUser(db.app, w.ana, async (c) => {
      await c.query("select set_config('nyx.checking', '1', true)");
      await c.query('select nyx.merge_proposal($1)', [p2]);
    })).rejects.toMatchObject({ code: 'NX409' });
    expect((await db.admin.query('select version, body from nyx.pages where id=$1', [id])).rows[0]).toEqual({ version: 2, body: 'CHANGED' });
  });
});

describe('N6: signing in again ends the presented old session', () => {
  it('the old cookie stops working, the new one works', async () => {
    const c = await new Client(api).signIn('ben');
    const old = c.cookie!;
    expect((await c.get('/api/me')).status).toBe(200);
    const r = await fetch(`${api.base}/auth/dev?user=ben`, { redirect: 'manual', headers: { cookie: old } });
    expect(r.status).toBe(302);
    const fresh = r.headers.getSetCookie()[0].split(';')[0];
    expect(fresh).not.toBe(old);
    const probe = new Client(api);
    probe.cookie = old; expect((await probe.get('/api/me')).status).toBe(401);
    probe.cookie = fresh; expect((await probe.get('/api/me')).status).toBe(200);
  });
});

describe('N7: production defaults', () => {
  const run = (env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, ['src/server.ts'], { cwd: ROOT, env: { PATH: process.env.PATH!, NYX_DATABASE_URL: db.appUrl, NYX_PORT: '0', ...env } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (/listening/.test(out)) p.kill(); });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    setTimeout(() => p.kill(), 8000);
  });
  it('in production, NYX_PUBLIC_URL must be https', { timeout: 20_000 }, async () => {
    const a = await run({ NODE_ENV: 'production', NYX_PUBLIC_URL: 'http://nyx.example.com' });
    expect(a.code).toBe(1); expect(a.out).toMatch(/https/);
    const b = await run({ NODE_ENV: 'production' });
    expect(b.code).toBe(1); expect(b.out).toMatch(/NYX_PUBLIC_URL/);
    const c = await run({ NODE_ENV: 'production', NYX_PUBLIC_URL: 'https://nyx.example.com', NYX_JWT_KEYS: `k1:${'a'.repeat(43)}`, NYX_COOKIE_KEY: 'b'.repeat(43), NYX_EDGE_KEY: 'e'.repeat(40) });
    expect(c.out).toMatch(/listening/);
  });
});
