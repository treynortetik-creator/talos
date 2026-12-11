import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createTestDb, type TestDb } from './helpers.ts';
import { Browser, RESOURCE, authorizeUrl, mcpCall, pkce, register, setPassword, startAuth, tokenPost, type Auth } from './oauth-helpers.ts';
import { startStub, type Stub } from './oidc-stub.ts';
import { sweepAllowlist } from '../src/allowlist.ts';

/** "Redeploying without an address" is a second server on the same database with a shorter list. */
let db: TestDb; let stub: Stub; let on: Auth; let off: Auth;
const gcfg = () => ({ clientId: stub.clientId, clientSecret: stub.clientSecret, discoveryUrl: `${stub.url}/.well-known/openid-configuration` });
beforeAll(async () => {
  db = await createTestDb(); stub = await startStub();
  on = await startAuth(db, { allowedEmails: ['sess@example.com', 'ref@example.com', 'sweep@example.com', 'spawn@example.com', 'both@example.com', 'stays@example.com'], google: gcfg() });
  off = await startAuth(db, { allowedEmails: ['stays@example.com'], google: gcfg() });
});
afterAll(async () => { await on.close(); await off.close(); await stub.close(); await db.drop(); });

async function googleIn(a: Auth, sub: string, email: string, name: string) {
  const b = new Browser(a.base);
  const r = await b.get('/auth/google');
  const loc = new URL(r.location!);
  stub.expect = { nonce: loc.searchParams.get('nonce')!, challenge: loc.searchParams.get('code_challenge')! };
  stub.next = { claims: { sub, email, name } };
  const cb = await b.get(`/auth/google/callback?code=c&state=${encodeURIComponent(loc.searchParams.get('state')!)}`);
  expect(cb.status).toBe(302);
  return b;
}
/** Signed in with Google, then the whole OAuth chain: returns the browser (session cookie), the tokens and the client. */
async function connected(sub: string, email: string, name: string) {
  const b = await googleIn(on, sub, email, name);
  const client = await register(on); const { verifier, challenge } = pkce();
  const au = await b.get(authorizeUrl(client, challenge)); await b.get(au.location!);
  const dec = await b.post('/oauth/consent', { req: new URL(au.location!, 'http://x').searchParams.get('req')!, decision: 'approve' });
  const tok = await tokenPost(on, { grant_type: 'authorization_code', code: new URL(dec.location!).searchParams.get('code')!, code_verifier: verifier, client_id: client, redirect_uri: 'http://127.0.0.1:5555/callback', resource: RESOURCE });
  expect(tok.status).toBe(200);
  const refresh = (a: Auth) => tokenPost(a, { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: client });
  return { b, tok, client, refresh };
}
const sessionsOf = async (handle: string) => Number((await db.admin.query('select count(*) from nyx.sessions s join nyx.users u on u.id = s.user_id where u.handle = $1', [handle])).rows[0].count);
const liveFamilies = async (handle: string) => Number((await db.admin.query('select count(*) from nyx.oauth_families f join nyx.users u on u.id = f.user_id where u.handle = $1 and f.revoked_at is null', [handle])).rows[0].count);

describe('allow-list removal ends a Google-only person by itself', () => {
  it('session lookup: works while listed; once the address is gone the request is signed out and the session is deleted (also at /authorize)', async () => {
    const c = await connected('sub-sess', 'sess@example.com', 'Sess');
    expect((await c.b.get('/api/me')).status).toBe(200);
    const b2 = new Browser(off.base); b2.jar = new Map(c.b.jar);
    const id = await register(off); const au = await b2.get(authorizeUrl(id, pkce().challenge));
    expect(au.location).toMatch(/^\/sign-in\?return_to=/); // signed out
    expect(await sessionsOf('sess')).toBe(0);
    const r = await b2.get('/api/me'); expect(r.status).toBe(401); expect(r.json.error.code).toBe('unauthenticated');
  });
  it('refresh is invalid_grant and the family is revoked; the access token already held is refused with 401', async () => {
    const c = await connected('sub-ref', 'ref@example.com', 'Ref');
    expect((await mcpCall(on, c.tok.json.access_token)).status).toBe(200);
    expect((await mcpCall(off, c.tok.json.access_token)).status).toBe(401);
    expect(await liveFamilies('ref')).toBe(1);
    expect((await c.refresh(off)).json.error).toBe('invalid_grant');
    expect(await liveFamilies('ref')).toBe(0);
    expect((await c.refresh(on)).json.error).toBe('invalid_grant'); // revoked for good, not merely refused once
  });
  it('a person who also has a password is not affected, and neither is a person still listed', async () => {
    await googleIn(on, 'sub-both', 'both@example.com', 'Both'); // creates the person
    await setPassword(on, db, 'both', 'a long passphrase of mine');
    for (const [sub, email] of [['sub-both', 'both@example.com'], ['sub-stays', 'stays@example.com']]) {
      const c = await connected(sub, email, 'X');
      const b2 = new Browser(off.base); b2.jar = new Map(c.b.jar);
      expect((await b2.get('/api/me')).status, email).toBe(200);
      const r = await c.refresh(off); expect(r.status, email).toBe(200);
      expect((await mcpCall(off, r.json.access_token)).status, email).toBe(200);
    }
  });
  it('start-up sweep: sessions deleted and families revoked for the unlisted Google-only person, counts only; the others keep theirs', async () => {
    const gone = await connected('sub-sweep', 'sweep@example.com', 'Sweep');
    const keep = await connected('sub-stays', 'stays@example.com', 'Stays');
    expect(await sessionsOf('sweep')).toBeGreaterThan(0); expect(await liveFamilies('sweep')).toBe(1);
    const n = await sweepAllowlist(db.app, ['stays@example.com', 'both@example.com']);
    expect(n.sessions).toBeGreaterThan(0); expect(n.families).toBeGreaterThanOrEqual(1);
    expect(await sessionsOf('sweep')).toBe(0); expect(await liveFamilies('sweep')).toBe(0);
    expect(Object.keys(n).sort()).toEqual(['families', 'sessions']);
    expect(await sessionsOf('stays')).toBeGreaterThan(0); expect(await liveFamilies('stays')).toBeGreaterThan(0);
    expect(await sessionsOf('both')).toBeGreaterThan(0); // has a password: never swept
    void gone; void keep;
  });
  it('the real start-up runs the sweep and logs counts only', { timeout: 40_000 }, async () => {
    await connected('sub-spawn', 'spawn@example.com', 'Spawn');
    expect(await liveFamilies('spawn')).toBe(1);
    const out = await new Promise<string>((resolve) => {
      const p = spawn(process.execPath, ['src/server.ts'], { cwd: new URL('..', import.meta.url).pathname, env: { PATH: process.env.PATH!, NYX_DATABASE_URL: db.appUrl, NYX_PORT: '0', NYX_DEV: '1', NYX_ALLOWED_EMAILS: 'stays@example.com,both@example.com' } });
      let o = ''; p.stdout.on('data', (d) => { o += d; if (/listening/.test(o)) p.kill(); }); p.stderr.on('data', (d) => (o += d));
      p.on('close', () => resolve(o)); setTimeout(() => p.kill(), 15000);
    });
    expect(out).toMatch(/allow-list sweep: \d+ session\(s\) and \d+ connection\(s\) ended/);
    expect(out).not.toContain('example.com'); expect(out).not.toContain('spawn');
    expect(await sessionsOf('spawn')).toBe(0); expect(await liveFamilies('spawn')).toBe(0);
  });
});
