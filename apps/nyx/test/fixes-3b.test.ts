import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { RESOURCE, connect, mcpCall, setPassword, startAuth, tokenPost, type Auth, authorizeUrl, pkce, register, Browser } from './oauth-helpers.ts';
import { runAdmin } from '../src/admin.ts';

let db: TestDb; let w: World; let a: Auth;
const PW = 'correct horse battery staple';
let teamPage: string;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); a = await startAuth(db);
  teamPage = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Atlas launch plan', body: 'team only text' });
  await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben harbour note', body: 'only ben' });
  for (const h of ['cleo', 'ben']) await setPassword(a, db, h, PW);
});
afterAll(async () => { await a.close(); await db.drop(); });
const refresh = (c: Awaited<ReturnType<typeof connect>>) => tokenPost(a, { grant_type: 'refresh_token', refresh_token: c.tok.json.refresh_token, client_id: c.clientId });
const text = (r: { text: string }) => r.text;

describe('B1: ending a person ends their connections (mid-connection)', () => {
  it('end-sessions (the allow-list removal hook): refresh is invalid_grant, an unredeemed code is dead, and the earlier access token lives at most its 15 minutes', async () => {
    const c = await connect(a, 'cleo', PW);
    // a second, not yet redeemed code for the same person
    const b = new Browser(a.base); await b.get('/auth/dev?user=cleo');
    const id = await register(a); const { verifier, challenge } = pkce();
    const au = await b.get(authorizeUrl(id, challenge)); await b.get(au.location!);
    const dec = await b.post('/oauth/consent', { req: new URL(au.location!, 'http://x').searchParams.get('req')!, decision: 'approve' });
    const code = new URL(dec.location!).searchParams.get('code')!;
    expect((await mcpCall(a, c.tok.json.access_token)).status).toBe(200);
    const out = await runAdmin(db.admin, ['end-sessions', 'cleo']);
    expect(out).toMatch(/connection/);
    expect((await refresh(c)).json.error).toBe('invalid_grant');
    expect((await tokenPost(a, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: id, redirect_uri: 'http://127.0.0.1:5555/callback', resource: RESOURCE })).json.error).toBe('invalid_grant');
    // chosen and documented: the access token already issued is a 15-minute JWT and is not looked up per call
    a.clock.advance(16 * 60_000);
    expect((await mcpCall(a, c.tok.json.access_token)).status).toBe(401);
    a.clock.advance(-16 * 60_000);
  });
  it('(a) a disabled person: refresh is invalid_grant and /mcp shows nothing they could reach', async () => {
    const c = await connect(a, 'ben', PW);
    expect(text(await mcpCall(a, c.tok.json.access_token, 'nyx_search', { q: 'harbour' }))).toContain('Ben harbour note');
    await db.admin.query('update nyx.users set disabled = true where id = $1', [w.ben]);
    try {
      expect((await refresh(c)).json.error).toBe('invalid_grant');
      const r = await mcpCall(a, c.tok.json.access_token, 'nyx_search', { q: 'harbour' });
      expect(r.status).toBe(401); // the client is told to stop, not given an empty 200
      expect(r.text).not.toContain('Ben harbour note'); expect(r.text).not.toContain('Atlas launch plan');
    } finally { await db.admin.query('update nyx.users set disabled = false where id = $1', [w.ben]); }
  });
  it('(b) a removed team membership: the next /mcp call no longer returns the team page (search and open); refresh still works for their own data', async () => {
    const c = await connect(a, 'ben', PW);
    expect(text(await mcpCall(a, c.tok.json.access_token, 'nyx_search', { q: 'launch' }))).toContain('Atlas launch plan');
    expect(text(await mcpCall(a, c.tok.json.access_token, 'nyx_open', { id: teamPage }))).toContain('team only text');
    await runAdmin(db.admin, ['remove-member', 'Atlas', 'ben']);
    try {
      expect(text(await mcpCall(a, c.tok.json.access_token, 'nyx_search', { q: 'launch' }))).not.toContain('Atlas launch plan');
      expect(text(await mcpCall(a, c.tok.json.access_token, 'nyx_open', { id: teamPage }))).not.toContain('team only text');
      const r = await refresh(c); expect(r.status).toBe(200);
      expect(text(await mcpCall(a, r.json.access_token, 'nyx_search', { q: 'harbour' }))).toContain('Ben harbour note');
    } finally { await runAdmin(db.admin, ['add-member', 'Atlas', 'ben']); }
  });
});

describe('S1: a password reset ends the connections too', () => {
  it('a new set-password link used for a person revokes their refresh families', async () => {
    const c = await connect(a, 'cleo', PW);
    await setPassword(a, db, 'cleo', 'a brand new passphrase 42');
    expect((await refresh(c)).json.error).toBe('invalid_grant');
  });
});

describe('N1: redirect_uri is required at /token when it was sent at /authorize', () => {
  it('a code exchange without redirect_uri is invalid_grant and the code stays usable with it', async () => {
    const b = new Browser(a.base); await b.get('/auth/dev?user=ben');
    const id = await register(a); const { verifier, challenge } = pkce();
    const au = await b.get(authorizeUrl(id, challenge)); await b.get(au.location!);
    const dec = await b.post('/oauth/consent', { req: new URL(au.location!, 'http://x').searchParams.get('req')!, decision: 'approve' });
    const code = new URL(dec.location!).searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: id, resource: RESOURCE };
    expect((await tokenPost(a, base)).json.error).toBe('invalid_grant');
    expect((await tokenPost(a, { ...base, redirect_uri: 'http://127.0.0.1:5555/callback' })).status).toBe(200);
  });
});

describe('S4: production refuses weak keys', () => {
  const run = (env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, ['src/server.ts'], { cwd: new URL('..', import.meta.url).pathname, env: { PATH: process.env.PATH!, NYX_DATABASE_URL: db.appUrl, NYX_PORT: '0', NODE_ENV: 'production', NYX_PUBLIC_URL: 'https://nyx.example.com', ...env } });
    let out = ''; p.stdout.on('data', (d) => { out += d; if (/listening/.test(out)) p.kill(); }); p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out })); setTimeout(() => p.kill(), 8000);
  });
  const good = { NYX_JWT_KEYS: `k1:${'a'.repeat(43)}`, NYX_COOKIE_KEY: 'b'.repeat(43), NYX_EDGE_KEY: 'e'.repeat(32) };
  it('a cookie key under 32 bytes or an edge key under 32 characters is fatal; good ones start', { timeout: 40_000 }, async () => {
    const a1 = await run({ ...good, NYX_COOKIE_KEY: 'changeme' }); expect(a1.code).toBe(1); expect(a1.out).toMatch(/NYX_COOKIE_KEY/);
    const a2 = await run({ ...good, NYX_EDGE_KEY: 'short' }); expect(a2.code).toBe(1); expect(a2.out).toMatch(/NYX_EDGE_KEY/);
    expect((await run(good)).out).toMatch(/listening/);
  });
});

describe('N3: a signed cookie works only for its own purpose', () => {
  it('an authz value is refused as a login value and the other way round', async () => {
    const { signValue, verifyValue } = await import('../src/signed-cookie.ts');
    const key = Buffer.alloc(32, 3); const clock = a.clock;
    const authz = signValue(key, 'authz', { req: 'x' }, 60_000, clock); const login = signValue(key, 'login', { s: 'x' }, 60_000, clock);
    expect(verifyValue(key, 'authz', authz, clock)).toBeTruthy(); expect(verifyValue(key, 'login', login, clock)).toBeTruthy();
    expect(verifyValue(key, 'login', authz, clock)).toBeNull(); expect(verifyValue(key, 'authz', login, clock)).toBeNull();
  });
});

describe('S5: the Caddy deploy artifact is pinned', () => {
  it('edge/Dockerfile is FROM caddy:<version>@sha256:<digest>, and the binary the tests run is that version', async () => {
    const df = readFileSync(new URL('../edge/Dockerfile', import.meta.url), 'utf8');
    const m = /^FROM caddy:(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64}$/m.exec(df);
    expect(m).toBeTruthy();
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync(process.env.NYX_CADDY ?? 'caddy', ['version']).toString()).toMatch(new RegExp(`^v${m![1].replace(/\./g, '\\.')}\\b`));
  });
});
