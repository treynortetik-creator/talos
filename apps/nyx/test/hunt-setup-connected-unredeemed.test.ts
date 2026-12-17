import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { Browser, authorizeUrl, connect, pkce, register, setPassword, startAuth, type Auth } from './oauth-helpers.ts';

let db: TestDb; let w: World; let a: Auth;
const PW = 'correct horse battery staple';
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); a = await startAuth(db); await setPassword(a, db, 'cleo', PW); });
afterAll(async () => { await a.close(); await db.drop(); });

describe('set-up: "Claude is connected"', () => {
  it('is not shown when the person pressed Approve but Claude never redeemed the code (it expired)', async () => {
    void w;
    const clientId = await register(a);
    const { challenge } = pkce();
    const b = new Browser(a.base);
    const au = await b.get(authorizeUrl(clientId, challenge));
    const rt = new URL(au.location!, 'http://x').searchParams.get('return_to')!;
    const si = await b.post('/auth/password', { username: 'cleo', password: PW, return_to: rt });
    await b.get(si.location!);
    const reqId = new URL(si.location!, 'http://x').searchParams.get('req')!;
    const dec = await b.post('/oauth/consent', { req: reqId, decision: 'approve' });
    expect(new URL(dec.location!).searchParams.get('code')).toBeTruthy();
    // Claude never exchanges the code; it dies after 5 minutes.
    await db.admin.query("update nyx.oauth_codes set expires_at = now() - interval '1 minute'");
    const s = await b.get('/api/setup-status');
    expect(s.status).toBe(200);
    expect(s.json.connection.connected).toBe(false);
    expect(s.json.state).toBe('not_connected');
  });

  it('is shown once Claude redeemed the code, and not once every refresh token expired', async () => {
    const b = new Browser(a.base);
    await connect(a, 'cleo', PW, { browser: b });
    const on = await b.get('/api/setup-status');
    expect(on.json.connection.connected).toBe(true);
    await db.admin.query("update nyx.oauth_refresh set expires_at = now() - interval '1 minute'");
    const off = await b.get('/api/setup-status');
    expect(off.json.connection.connected).toBe(false);
  });

  it('a read-only (pages:read) grant is not "Claude is connected"', async () => {
    await db.admin.query('delete from nyx.oauth_families');
    const b = new Browser(a.base);
    await connect(a, 'cleo', PW, { browser: b });
    await db.admin.query("update nyx.oauth_families set scope = 'pages:read'");
    const s = await b.get('/api/setup-status');
    expect(s.json.connection.connected).toBe(false);
  });
});
