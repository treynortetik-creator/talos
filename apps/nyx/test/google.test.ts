import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { Browser, authorizeUrl, pkce, register, startAuth, type Auth } from './oauth-helpers.ts'
import { startStub, type Stub } from './oidc-stub.ts';

let db: TestDb; let a: Auth; let stub: Stub;
beforeAll(async () => {
  db = await createTestDb(); await seedWorld(db); stub = await startStub();
  a = await startAuth(db, { allowedEmails: ['Owner@example.com'], google: { clientId: stub.clientId, clientSecret: stub.clientSecret, discoveryUrl: `${stub.url}/.well-known/openid-configuration` } });
});
afterAll(async () => { await a.close(); await stub.close(); await db.drop(); });

/** Starts the flow in a browser and returns what the provider would have been told. */
async function begin(b: Browser, returnTo = '/team') {
  const r = await b.get(`/auth/google?return_to=${encodeURIComponent(returnTo)}`);
  const loc = new URL(r.location!);
  stub.expect = { nonce: loc.searchParams.get('nonce')!, challenge: loc.searchParams.get('code_challenge')! };
  stub.next = {};
  return { r, loc, state: loc.searchParams.get('state')! };
}
const finish = (b: Browser, state: string, code = 'c1') => b.get(`/auth/google/callback?code=${code}&state=${encodeURIComponent(state)}`);
const NOT = '/sign-in?e=not_allowed';

describe('Google (identity only), against a local OIDC stub', () => {
  it('success: creates the person from the allowlisted email, binds sub, cookie, 302 to return_to; no password is involved', async () => {
    const b = new Browser(a.base); const { state } = await begin(b);
    const r = await finish(b, state);
    expect(r.status).toBe(302); expect(r.location).toBe('/team');
    expect(r.headers.getSetCookie().find((c) => c.startsWith('nyx_dev='))).toBeTruthy();
    expect((await b.get('/api/me')).json.handle ?? (await b.get('/api/me')).status).toBeTruthy();
    const u = (await db.admin.query(`select u.handle, u.display_name from nyx.identities i join nyx.users u on u.id = i.user_id where i.sub = 'sub-owner-1'`)).rows[0];
    expect(u).toEqual({ handle: 'owner', display_name: 'Owner Person' });
    expect(r.headers.getSetCookie().some((c) => /^nyx_dev_login=;/.test(c) || /nyx_dev_login=; .*Max-Age=0/.test(c))).toBe(true);
  });
  it('bad iss, aud, nonce, exp, unverified email, missing sub: all not_allowed with no cookie', async () => {
    const cases: Record<string, Record<string, unknown>> = {
      iss: { iss: 'https://evil.example' }, aud: { aud: 'someone-else' }, nonce: { nonce: 'not-the-nonce' }, exp: { exp: 1000 },
      unverified: { email_verified: false }, unverifiedString: { email_verified: undefined }, noSub: { sub: undefined }, noEmail: { email: undefined },
    };
    for (const [name, claims] of Object.entries(cases)) {
      const b = new Browser(a.base); const { state } = await begin(b); stub.next = { claims };
      const r = await finish(b, state);
      expect(r.status, name).toBe(303); expect(r.location, name).toBe(NOT);
      expect(r.headers.getSetCookie().some((c) => c.startsWith('nyx_dev=') && !/Max-Age=0/.test(c)), name).toBe(false);
    }
  });
  it('an id_token signed with another key, or alg none, is refused', async () => {
    for (const next of [{ badKey: true }, { alg: 'none' }, { alg: 'HS256' }]) {
      const b = new Browser(a.base); const { state } = await begin(b); stub.next = next;
      expect((await finish(b, state)).location, JSON.stringify(next)).toBe(NOT);
    }
  });
  it('an email off the allowlist is not_allowed and creates nobody', async () => {
    const before = (await db.admin.query('select count(*) from nyx.users')).rows[0].count;
    const b = new Browser(a.base); const { state } = await begin(b); stub.next = { claims: { email: 'stranger@example.com', sub: 'sub-stranger' } };
    expect((await finish(b, state)).location).toBe(NOT);
    expect((await db.admin.query('select count(*) from nyx.users')).rows[0].count).toBe(before);
  });
  it('a second sub for an address that is already bound is not_allowed and never a second person; the bound email is stored lowercased', async () => {
    const before = (await db.admin.query('select count(*) from nyx.users')).rows[0].count;
    for (const email of ['owner@example.com', 'OWNER@example.com']) {
      const b = new Browser(a.base); const { state } = await begin(b); stub.next = { claims: { sub: 'sub-owner-2', email } };
      expect((await finish(b, state)).location, email).toBe(NOT);
    }
    expect((await db.admin.query('select count(*) from nyx.users')).rows[0].count).toBe(before);
    expect((await db.admin.query(`select email from nyx.identities where sub = 'sub-owner-1'`)).rows[0].email).toBe('owner@example.com');
  });
  it('a cookie of the other purpose is refused: the authorize cookie cannot stand in for the login cookie', async () => {
    const b = new Browser(a.base); const { state } = await begin(b);
    const au = new Browser(a.base); await au.get('/auth/dev?user=cleo');
    const id = await register(a); const r = await au.get(authorizeUrl(id, pkce().challenge));
    expect(r.status).toBe(302);
    b.jar.set('nyx_dev_login', au.jar.get('nyx_dev_authz')!);
    expect((await finish(b, state)).location).toBe(NOT);
  });
  it('the allowlist is checked at every sign-in: a bound person whose email left it is refused', async () => {
    const b = new Browser(a.base); const { state } = await begin(b); stub.next = { claims: { email: 'moved@example.com' } };
    expect((await finish(b, state)).location).toBe(NOT);
  });
  it('a disabled person cannot sign in with Google', async () => {
    await db.admin.query(`update nyx.users set disabled = true where handle = 'owner'`);
    try { const b = new Browser(a.base); const { state } = await begin(b); expect((await finish(b, state)).location).toBe(NOT); }
    finally { await db.admin.query(`update nyx.users set disabled = false where handle = 'owner'`); }
  });
  it('bad or missing state, no login cookie, a provider error, a replayed cookie after 10 minutes: all not_allowed', async () => {
    const b = new Browser(a.base); await begin(b);
    expect((await finish(b, 'wrong-state')).location).toBe(NOT);
    const noCookie = new Browser(a.base); const { state } = await begin(new Browser(a.base));
    expect((await finish(noCookie, state)).location).toBe(NOT);
    const b2 = new Browser(a.base); await begin(b2);
    expect((await b2.get('/auth/google/callback?error=access_denied&state=x')).location).toBe(NOT);
    const b3 = new Browser(a.base); const s3 = await begin(b3); a.clock.advance(11 * 60_000);
    expect((await finish(b3, s3.state)).location).toBe(NOT); a.clock.advance(-11 * 60_000);
  });
  it('return_to is checked against the allow-list at the start (anything else becomes /)', async () => {
    const b = new Browser(a.base); const { state } = await begin(b, '//evil.example/x');
    expect((await finish(b, state)).location).toBe('/');
  });
});
