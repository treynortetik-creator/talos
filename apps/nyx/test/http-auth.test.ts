import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createTestDb, seedWorld, addPage, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';
import { isLoopbackPeer } from '../src/http.ts';
import { runAdmin } from '../src/admin.ts';
import { EDGE_ROUTES_HASH } from '../src/edge.ts';

let db: TestDb; let w: World; let api: Api; let page: string;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  api = await startApi(db);
  page = await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben note', body: 'x' });
});
afterAll(async () => { await api.close(); await db.drop(); });
const sessions = async () => (await db.admin.query('select * from nyx.sessions')).rows;
const day = (n: number) => `${n} days`;

describe('the session cookie', () => {
  it('loopback dev: nyx_dev, HttpOnly, SameSite=Lax, Path=/, no Domain, no Secure', async () => {
    const r = await fetch(`${api.base}/auth/dev?user=ben&return_to=/team`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/team');
    const sc = r.headers.getSetCookie()[0];
    expect(sc).toMatch(/^nyx_dev=[A-Za-z0-9_-]{40,}/);
    expect(sc).toMatch(/HttpOnly/i); expect(sc).toMatch(/SameSite=Lax/i); expect(sc).toMatch(/Path=\//);
    expect(sc).not.toMatch(/Domain/i); expect(sc).not.toMatch(/Secure/i);
  });
  it('production-style public URL: __Host-nyx with Secure', async () => {
    const a = await startApi(db, { publicUrl: 'https://example.com' });
    try {
      const r = await fetch(`${a.base}/auth/dev?user=ben`, { redirect: 'manual' });
      const sc = r.headers.getSetCookie()[0];
      expect(sc).toMatch(/^__Host-nyx=/); expect(sc).toMatch(/; Secure/i); expect(sc).toMatch(/HttpOnly/i);
      expect(sc).toMatch(/SameSite=Lax/i); expect(sc).toMatch(/Path=\//); expect(sc).not.toMatch(/Domain/i);
      expect(r.headers.get('location')).toBe('/'); // no return_to: the front page
    } finally { await a.close(); }
  });
  it('return_to is checked against the allow-list: anything else lands on /', async () => {
    for (const bad of ['//evil.example', '/%2f%2fevil', '\\x', '/page/not-a-uuid', 'https://evil.example/', '/search?q=1', '/team%5cx']) {
      const r = await fetch(`${api.base}/auth/dev?user=ben&return_to=${encodeURIComponent(bad)}`, { redirect: 'manual' });
      expect(r.headers.get('location'), bad).toBe('/');
    }
  });
  it('a new id at every sign-in; only a sha256 hash is stored, and the hash is never the cookie', async () => {
    const a = await new Client(api).signIn('ben'); const b = await new Client(api).signIn('ben');
    expect(a.cookie).not.toBe(b.cookie);
    const id = a.cookie!.split('=')[1];
    expect(Buffer.from(id, 'base64url').length).toBe(32);
    const want = createHash('sha256').update(Buffer.from(id, 'base64url')).digest('hex');
    const rows = await sessions();
    expect(rows.some((r) => Buffer.from(r.id_hash).toString('hex') === want)).toBe(true);
    expect(rows.every((r) => Buffer.from(r.id_hash).toString('hex') !== Buffer.from(id).toString('hex'))).toBe(true);
  });
  it('the app role never reads the session table and no answer carries a hash', async () => {
    await expect(db.app.query('select * from nyx.sessions')).rejects.toThrow(/permission denied/);
    await expect(db.app.query('select id_hash from nyx.sessions')).rejects.toThrow(/permission denied/);
    const c = await new Client(api).signIn('ben');
    const hash = Buffer.from((await sessions()).at(-1)!.id_hash).toString('hex');
    for (const p of ['/api/me', '/api/start', `/api/pages/${page}`]) {
      const r = await c.get(p);
      expect(r.text, p).not.toContain(hash);
      expect(r.text, p).not.toContain(c.cookie!.split('=')[1]);
    }
  });
});

describe('the Origin check', () => {
  it('a cookie write with no Origin, Origin: null or another origin is 403 bad_origin and changes nothing', async () => {
    const c = await new Client(api).signIn('ben');
    const body = { base_version: 1, title: 'Changed' };
    for (const origin of [null, 'null', 'https://evil.example', api.origin + '.evil.example', api.origin + '/']) {
      const r = await c.put(`/api/pages/${page}`, body, { origin });
      expect(r.status, String(origin)).toBe(403);
      expect(r.json.error.code).toBe('bad_origin');
    }
    expect((await db.admin.query('select title, version from nyx.pages where id=$1', [page])).rows[0]).toMatchObject({ title: 'Ben note', version: 1 });
    expect((await c.put(`/api/pages/${page}`, body)).status).toBe(200); // the right Origin works
  });
  it('GET needs no Origin', async () => {
    const c = await new Client(api).signIn('ben');
    expect((await c.get('/api/me', { origin: null })).status).toBe(200);
  });
  it('a write with no session is 401, not a bypass', async () => {
    const r = await new Client(api).put(`/api/pages/${page}`, { base_version: 1 });
    expect(r.status).toBe(401);
  });
});

describe('sign-out', () => {
  it('needs Origin even with no session', async () => {
    const r = await new Client(api).post('/auth/sign-out', undefined, { origin: null });
    expect(r.status).toBe(403);
    const ok = await new Client(api).post('/auth/sign-out');
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ signed_out: true, drop_local_data: true });
  });
  it('deletes the session, clears the cookie and sends Clear-Site-Data', async () => {
    const c = await new Client(api).signIn('ben');
    const before = (await sessions()).length;
    const r = await c.post('/auth/sign-out');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ signed_out: true, drop_local_data: true });
    expect(r.headers.get('clear-site-data')).toBe('"cache", "storage"');
    expect(r.headers.getSetCookie()[0]).toMatch(/^nyx_dev=;.*Max-Age=0/i);
    expect((await sessions()).length).toBe(before - 1);
    expect((await c.get('/api/me')).status).toBe(401);
  });
  it('is POST only', async () => {
    const r = await new Client(api).get('/auth/sign-out');
    expect(r.status).toBe(405); expect(r.headers.get('allow')).toBe('POST');
  });
});

describe('session lifetime (14 days idle, 30 days absolute), time moved by ageing the stored times', () => {
  const age = async (cookie: string, created: string, lastUsed: string) => {
    const id = Buffer.from(cookie.split('=')[1], 'base64url');
    const h = createHash('sha256').update(id).digest();
    await db.admin.query(`update nyx.sessions set created_at = now() - $2::interval, last_used = now() - $3::interval where id_hash = $1`, [h, created, lastUsed]);
  };
  it('idle: 13 days is fine, 15 days is a 401', async () => {
    const c = await new Client(api).signIn('ben');
    await age(c.cookie!, day(13), day(13));
    expect((await c.get('/api/me')).status).toBe(200); // and that touched it
    await age(c.cookie!, day(15), day(15));
    const r = await c.get('/api/me');
    expect(r.status).toBe(401); expect(r.json.error.code).toBe('unauthenticated');
  });
  it('a touch keeps an active session alive past 14 days of age', async () => {
    const c = await new Client(api).signIn('ben');
    await age(c.cookie!, day(20), day(1));
    expect((await c.get('/api/me')).status).toBe(200);
  });
  it('absolute: used a minute ago but created 31 days ago is a 401; 29 days is fine', async () => {
    const c = await new Client(api).signIn('ben');
    await age(c.cookie!, day(29), '1 minute');
    expect((await c.get('/api/me')).status).toBe(200);
    await age(c.cookie!, day(31), '1 minute');
    expect((await c.get('/api/me')).status).toBe(401);
  });
});

describe('ending sessions', () => {
  it('disabling a person deletes every session of theirs at once (and only theirs)', async () => {
    await db.admin.query("insert into nyx.users (handle, display_name) values ('gus','Gus')");
    const gus = (await db.admin.query("select id from nyx.users where handle='gus'")).rows[0].id;
    const g1 = await new Client(api).signIn('gus'); const g2 = await new Client(api).signIn('gus');
    const ben = await new Client(api).signIn('ben');
    expect((await g1.get('/api/me')).status).toBe(200);
    await runAdmin(db.admin, ['disable-user', 'gus']);
    expect((await sessions()).filter((r) => r.user_id === gus).length).toBe(0);
    expect((await g1.get('/api/me')).status).toBe(401);
    expect((await g2.get('/api/me')).status).toBe(401);
    expect((await ben.get('/api/me')).status).toBe(200);
    // and a disabled person cannot start one
    const r = await fetch(`${api.base}/auth/dev?user=gus`, { redirect: 'manual' });
    expect(r.status).toBe(404);
  });
  it('end-sessions (the allow-list removal hook) deletes a person\'s sessions and is audited', async () => {
    const c = await new Client(api).signIn('cleo');
    await runAdmin(db.admin, ['end-sessions', 'cleo']);
    expect((await c.get('/api/me')).status).toBe(401);
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action='admin_end_sessions'")).rows[0].n).toBe(1);
  });
  it('the definer functions are the only way in: create/lookup/delete', async () => {
    await expect(db.app.query('select nyx.session_lookup($1)', [Buffer.alloc(32)])).resolves.toBeTruthy();
    expect((await db.app.query('select nyx.session_lookup($1) as u', [Buffer.alloc(32)])).rows[0].u).toBeNull();
    await expect(db.app.query('delete from nyx.sessions')).rejects.toThrow(/permission denied/);
    await expect(db.app.query("insert into nyx.sessions (id_hash, user_id) values ($1, $2)", [Buffer.alloc(32, 1), w.ben])).rejects.toThrow(/permission denied/);
  });
});

describe('the dev sign-in is absent unless it is allowed', () => {
  it('404 when NYX_DEV is off', async () => {
    const a = await startApi(db, { dev: false });
    try {
      expect((await fetch(`${a.base}/auth/dev?user=ben`, { redirect: 'manual' })).status).toBe(404);
      expect((await fetch(`${a.base}/dev/token?user=ben`)).status).toBe(404);
    } finally { await a.close(); }
  });
  it('the process refuses to start with the dev route on in production', () => {
    const auth = new DevTokenAuth();
    expect(() => createNyxServer({ pool: db.app, verifier: auth, publicUrl: 'https://example.com', nodeEnv: 'production', dev: { auth, enabled: true } }))
      .toThrow(/production/);
  });
  it('loopback peers only', async () => {
    expect(isLoopbackPeer('127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('::1')).toBe(true);
    expect(isLoopbackPeer('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('10.0.0.5')).toBe(false);
    expect(isLoopbackPeer('::ffff:10.0.0.5')).toBe(false);
    expect(isLoopbackPeer(undefined)).toBe(false);
    // a real non-loopback connection to a server listening on all addresses
    const ext = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === 'IPv4');
    if (!ext) return; // no outside address on this machine: the unit checks above carry it
    const auth = new DevTokenAuth(Buffer.from('k'.repeat(40)));
    const srv = createNyxServer({ pool: db.app, verifier: auth, publicUrl: 'http://127.0.0.1:43940', nodeEnv: 'test', dev: { auth, enabled: true } });
    await new Promise<void>((r) => srv.listen(0, '0.0.0.0', r));
    try {
      const port = (srv.address() as { port: number }).port;
      expect((await fetch(`http://${ext.address}:${port}/auth/dev?user=ben`, { redirect: 'manual' })).status).toBe(404);
      expect((await fetch(`http://${ext.address}:${port}/dev/token?user=ben`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/auth/dev?user=ben`, { redirect: 'manual' })).status).toBe(302);
    } finally { await new Promise((r) => srv.close(r)); }
  });
  it('an unknown handle is a plain 404', async () => {
    expect((await fetch(`${api.base}/auth/dev?user=nobody`, { redirect: 'manual' })).status).toBe(404);
  });
});

describe('/api takes the session cookie only', () => {
  it('a bearer token is refused with 401, with or without a good cookie', async () => {
    const token = (await (await fetch(`${api.base}/dev/token?user=ben`)).json()).token as string;
    const none = await new Client(api).get('/api/me', { headers: { authorization: `Bearer ${token}` } });
    expect(none.status).toBe(401); expect(none.json.error.code).toBe('unauthenticated');
    const c = await new Client(api).signIn('ben');
    expect((await c.get('/api/me', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await c.get('/api/me')).status).toBe(200);
  });
  it('the cookie is never accepted on /mcp', async () => {
    const c = await new Client(api).signIn('ben');
    const r = await c.req('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { headers: { accept: 'application/json, text/event-stream' } });
    expect(r.status).toBe(401);
  });
  it('401 has the documented shape, never a redirect', async () => {
    const r = await new Client(api).get('/api/me');
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ error: { code: 'unauthenticated', message: 'Sign in to continue.', sign_in_url: '/sign-in' } });
  });
});

describe('request rules', () => {
  let c: Client;
  beforeAll(async () => { c = await new Client(api).signIn('ben'); });
  it('every /api answer is private, no-store', async () => {
    const r = await c.get('/api/me');
    expect(r.headers.get('cache-control')).toBe('private, no-store');
  });
  it('unknown field is 422 unknown_field; wrong type is 422', async () => {
    const r = await c.put(`/api/pages/${page}`, { base_version: 99, nope: 1 });
    expect(r.status).toBe(422);
    expect(r.json.error.code).toBe('validation_failed');
    expect(r.json.error.fields).toContainEqual({ field: 'nope', code: 'unknown_field', message: expect.any(String) });
  });
  it('body over 1 MB is 413', async () => {
    const r = await c.put(`/api/pages/${page}`, { base_version: 1, body: 'x'.repeat(1_100_000) });
    expect(r.status).toBe(413); expect(r.json.error.code).toBe('body_too_large');
  });
  it('not JSON is 415, broken JSON is 400', async () => {
    expect((await c.req('PUT', `/api/pages/${page}`, undefined, { raw: '{}', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    const r = await c.req('PUT', `/api/pages/${page}`, undefined, { raw: '{not json' });
    expect(r.status).toBe(400); expect(r.json.error.code).toBe('bad_request');
  });
  it('405 with Allow, 404 for an unknown path, 404 (not 422) for a malformed id', async () => {
    const m = await c.req('DELETE', '/api/me');
    expect(m.status).toBe(405); expect(m.headers.get('allow')).toMatch(/GET/);
    expect((await c.get('/api/nothing-here')).status).toBe(404);
    expect((await c.get('/api/pages/not-a-uuid')).status).toBe(404);
  });
  it('/healthz answers with the database state and no auth', async () => {
    const r = await new Client(api).get('/healthz');
    expect(r.status).toBe(200); expect(r.json).toEqual({ ok: true, db: 'up', upload_max: 200 * 1024 * 1024, routes_hash: EDGE_ROUTES_HASH, features: ['claude-com-callback', 'relay-callback-list'] });
  });
});
