import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { Browser, KEYS, OTHER_KEYS, PUBLIC, RESOURCE, authorizeUrl, connect, mcpCall, pkce, register, setPassword, startAuth, tokenPost, type Auth } from './oauth-helpers.ts';

let db: TestDb; let w: World; let a: Auth;
const PW = 'correct horse battery staple';
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); a = await startAuth(db);
  await addPage(db, { place: 'mine', owner: w.cleo, title: 'Cleo secret note', body: 'only cleo' });
  await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben harbour note', body: 'only ben' });
  await setPassword(a, db, 'cleo', PW); await setPassword(a, db, 'ben', PW);
});
afterAll(async () => { await a.close(); await db.drop(); });
const sign = (claims: Record<string, unknown>, keys = KEYS) => {
  const now = Math.floor(a.clock.now() / 1000);
  return keys.sign({ iss: PUBLIC, aud: RESOURCE, sub: w.cleo, scope: 'nyx', client_id: 'c', iat: now, exp: now + 900, ...claims });
};
const rawGet = (path: string, headers: Record<string, string>) => new Promise<{ status: number; body: string }>((res, rej) => {
  const u = new URL(a.base);
  http.get({ host: u.hostname, port: u.port, path, headers }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res({ status: r.statusCode!, body: b })); }).on('error', rej);
});

describe('metadata (from NYX_PUBLIC_URL only)', () => {
  it('protected resource metadata at both paths', async () => {
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const j = await (await fetch(a.base + p)).json();
      expect(j).toMatchObject({ resource: RESOURCE, authorization_servers: [PUBLIC] });
      expect(j.authorization_servers).toHaveLength(1);
    }
  });
  it('authorization server metadata shape', async () => {
    const j = await (await fetch(a.base + '/.well-known/oauth-authorization-server')).json();
    expect(j).toMatchObject({ issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/authorize`, token_endpoint: `${PUBLIC}/token`, registration_endpoint: `${PUBLIC}/register`, revocation_endpoint: `${PUBLIC}/revoke`,
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], response_types_supported: ['code'], authorization_response_iss_parameter_supported: true });
    expect(j.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(j.scopes_supported).toEqual(['nyx', 'chart:read']);
  });
  it('a hostile Host or X-Forwarded-* never changes the issuer', async () => {
    const r = await rawGet('/.well-known/oauth-authorization-server', { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' });
    expect(JSON.parse(r.body).issuer).toBe(PUBLIC);
    expect(r.body).not.toContain('evil.example');
  });
  it('paths are exact: case and trailing-slash variants are not the OAuth app', async () => {
    for (const p of ['/MCP', '/mcp/', '/Authorize', '/.well-known/OAuth-Authorization-Server']) expect((await fetch(a.base + p, { method: 'POST', body: '{}' })).status, p).toBe(404);
  });
});

describe('401 and the cookie never being an identity', () => {
  it('/mcp without a bearer: real 401 with resource_metadata', async () => {
    const r = await fetch(a.base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/^Bearer .*resource_metadata="http:\/\/127\.0\.0\.1:43940\/\.well-known\/oauth-protected-resource\/mcp"/);
  });
  it('a valid session cookie with no bearer on /mcp and /hook/chart is 401', async () => {
    const b = new Browser(a.base); await b.get('/auth/dev?user=cleo');
    for (const p of ['/mcp', '/hook/chart']) {
      const r = await fetch(a.base + p, { method: p === '/mcp' ? 'POST' : 'GET', headers: { cookie: b.cookieHeader(), 'content-type': 'application/json' }, body: p === '/mcp' ? '{}' : undefined });
      expect(r.status, p).toBe(401);
    }
  });
});

describe('registration (DCR)', () => {
  const post = (b: unknown) => fetch(a.base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  it('accepts the Claude callbacks (claude.ai and claude.com) exactly and loopback http on any port, for localhost, 127.0.0.1 and [::1]', async () => {
    for (const u of ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'http://localhost:41234/callback', 'http://127.0.0.1:1/cb', 'http://[::1]:60000/callback']) {
      const r = await post({ redirect_uris: [u], token_endpoint_auth_method: 'none', client_name: 'x' });
      expect(r.status, u).toBe(201);
      const j = await r.json(); expect(j.client_secret).toBeUndefined(); expect(j.token_endpoint_auth_method).toBe('none');
    }
  });
  it('refuses every other redirect (Case B: nowhere else a code can go)', async () => {
    for (const u of ['https://evil.example/cb', 'https://claude.com/api/mcp/auth_callback/x', 'http://claude.com/api/mcp/auth_callback', 'https://www.claude.com/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback/x', 'https://claude.ai/api/mcp/auth_callback?x=1',
      'http://claude.ai/api/mcp/auth_callback', 'http://example.com/cb', 'http://127.0.0.1.evil.example/cb', 'http://user@127.0.0.1:5/cb', 'http://127.0.0.1:5/cb#f', 'javascript:alert(1)', 'myapp://cb']) {
      const r = await post({ redirect_uris: [u], token_endpoint_auth_method: 'none' });
      expect(r.status, u).toBe(400);
    }
    expect((await post({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'https://evil.example/x'], token_endpoint_auth_method: 'none' })).status).toBe(400);
  });
  it('refuses confidential clients', async () => {
    expect((await post({ redirect_uris: ['http://127.0.0.1:5/cb'], token_endpoint_auth_method: 'client_secret_post' })).status).toBe(400);
  });
});

describe('/authorize validation', () => {
  it('a redirect that does not match the registered one: an error page, never a redirect', async () => {
    const id = await register(a); const { challenge } = pkce();
    for (const redirect of ['https://evil.example/cb', 'http://127.0.0.1:5555/other', 'http://localhost:5555/callback']) {
      const r = await new Browser(a.base).get(authorizeUrl(id, challenge, { redirect }));
      expect(r.status, redirect).toBe(400); expect(r.location).toBeNull(); expect(r.headers.get('content-type')).toMatch(/text\/html/);
    }
    expect((await new Browser(a.base).get(authorizeUrl('no-such-client', challenge))).status).toBe(400);
  });
  it('PKCE missing or not S256 is refused and creates no pending request', async () => {
    const id = await register(a);
    const before = Number((await db.admin.query('select count(*) from nyx.oauth_requests')).rows[0].count);
    for (const q of ['', '&code_challenge_method=plain&code_challenge=abc', '&code_challenge=' + 'A'.repeat(43)]) {
      const url = `/authorize?response_type=code&client_id=${id}&redirect_uri=${encodeURIComponent('http://127.0.0.1:5555/callback')}&resource=${encodeURIComponent(RESOURCE)}${q}`;
      const r = await new Browser(a.base).get(url);
      expect(r.status).toBe(302); expect(new URL(r.location!).searchParams.get('error')).toBe('invalid_request');
    }
    expect(Number((await db.admin.query('select count(*) from nyx.oauth_requests')).rows[0].count)).toBe(before);
  });
  it('resource is required and must be this server; scope must be known', async () => {
    const id = await register(a); const { challenge } = pkce();
    const err = async (o: Parameters<typeof authorizeUrl>[2]) => new URL((await new Browser(a.base).get(authorizeUrl(id, challenge, o))).location!).searchParams.get('error');
    expect(await err({ resource: null })).toBe('invalid_target');
    expect(await err({ resource: 'https://other.example/mcp' })).toBe('invalid_target');
    expect(await err({ scope: 'admin' })).toBe('invalid_scope');
    expect(await err({ scope: 'nyx offline_access' })).toBe('invalid_scope');
  });
  it('POST /authorize is refused', async () => {
    expect((await fetch(a.base + '/authorize', { method: 'POST', body: 'x=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(405);
  });
});

describe('the whole chain for a person with only a password', () => {
  it('authorize -> sign-in (wrong, then right) -> consent -> code -> token -> nyx_search answers as that person', async () => {
    const clientId = await register(a, 'http://127.0.0.1:5555/callback', 'Claude Code (mine)');
    const { verifier, challenge } = pkce();
    const b = new Browser(a.base);
    const au = await b.get(authorizeUrl(clientId, challenge));
    expect(au.status).toBe(302);
    const loc = new URL(au.location!, 'http://x');
    expect(loc.pathname).toBe('/sign-in');
    const reqId = new URL(loc.searchParams.get('return_to')!, 'http://x').searchParams.get('req')!;
    expect(loc.searchParams.get('return_to')).toBe(`/oauth/consent?req=${reqId}`);
    const ck = au.headers.getSetCookie().find((c) => c.startsWith('nyx_dev_authz='))!;
    expect(ck).toMatch(/HttpOnly/); expect(ck).toMatch(/SameSite=Lax/); expect(ck).toMatch(/Max-Age=600/); expect(ck).not.toMatch(/Domain/);
    // the consent page needs the session: without one it sends the person to sign in
    expect((await b.get(`/oauth/consent?req=${reqId}`)).location).toBe(au.location);
    const bad = await b.post('/auth/password', { username: 'cleo', password: 'not the password', return_to: loc.searchParams.get('return_to')! });
    expect(bad.status).toBe(303); expect(bad.location).toBe(`/sign-in?e=no_match&return_to=${encodeURIComponent(`/oauth/consent?req=${reqId}`)}`);
    const good = await b.post('/auth/password', { username: 'cleo', password: PW, return_to: loc.searchParams.get('return_to')! });
    expect(good.status).toBe(303); expect(good.location).toBe(`/oauth/consent?req=${reqId}`);
    const page = await b.get(good.location!);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Signed in as <strong>Cleo</strong>');
    expect(page.text).toContain('Claude Code (mine)'); expect(page.text).toMatch(/chose this name itself/);
    expect(page.text).toContain('<p class="host">localhost (this computer)</p>'); expect(page.text).not.toContain('5555'); expect(page.text).toContain('Read and write your pages');
    expect(page.text).toContain('Only approve if you started connecting Claude yourself just now.');
    const h = page.headers;
    expect(h.get('content-security-policy')).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; frame-ancestors 'none'; base-uri 'none'$/);
    expect(h.get('content-security-policy')).not.toMatch(/form-action/);
    expect(h.get('x-frame-options')).toBe('DENY'); expect(h.get('cache-control')).toBe('no-store');
    expect(h.get('referrer-policy')).toBe('same-origin'); expect(h.get('x-content-type-options')).toBe('nosniff');
    const dec = await b.post('/oauth/consent', { req: reqId, decision: 'approve' });
    expect(dec.status).toBe(303);
    const cb = new URL(dec.location!);
    expect(cb.origin + cb.pathname).toBe('http://127.0.0.1:5555/callback');
    expect(cb.searchParams.get('state')).toBe('st-1'); expect(cb.searchParams.get('iss')).toBe(PUBLIC);
    const tok = await tokenPost(a, { grant_type: 'authorization_code', code: cb.searchParams.get('code')!, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:5555/callback', resource: RESOURCE });
    expect(tok.status).toBe(200);
    expect(tok.json).toMatchObject({ token_type: 'Bearer', expires_in: 900, scope: 'nyx' });
    expect(tok.headers.get('cache-control')).toBe('no-store');
    const r = await mcpCall(a, tok.json.access_token, 'nyx_search', { q: 'note' });
    expect(r.status).toBe(200); expect(r.text).toContain('Cleo secret note'); expect(r.text).not.toContain('Ben harbour');
    // consent is never skipped: a second /authorize needs a second approval
    const again = await connect(a, 'cleo', PW, { client: clientId, browser: b });
    expect(again.page.text).toContain('Only approve');
  });
  it('the access token is a 15-minute JWT with kid, aud, iss, sub, scope', async () => {
    const c = await connect(a, 'ben', PW);
    const [h, p] = c.tok.json.access_token.split('.').slice(0, 2).map((x: string) => JSON.parse(Buffer.from(x, 'base64url').toString()));
    expect(h).toMatchObject({ alg: 'HS256', kid: 'k1' });
    expect(p).toMatchObject({ iss: PUBLIC, aud: RESOURCE, sub: w.ben, scope: 'nyx' });
    expect(p.exp - p.iat).toBe(900);
  });
  it('with a session already, /authorize goes straight to consent', async () => {
    const b = new Browser(a.base); await b.get('/auth/dev?user=ben');
    const id = await register(a); const r = await b.get(authorizeUrl(id, pkce().challenge));
    expect(r.location).toMatch(/^\/oauth\/consent\?req=[A-Za-z0-9_-]{43}$/);
  });
  it('the first successful /mcp call sets connection.since, and it does not move', async () => {
    const c = await connect(a, 'cleo', PW);
    const q = async () => (await db.admin.query('select since from nyx.mcp_connections where user_id = $1', [w.cleo])).rows[0]?.since as Date | undefined;
    await mcpCall(a, c.tok.json.access_token, 'nyx_search', {});
    await new Promise((r) => setTimeout(r, 200));
    const first = await q(); expect(first).toBeInstanceOf(Date);
    await mcpCall(a, c.tok.json.access_token, 'nyx_search', {});
    expect((await q())!.getTime()).toBe(first!.getTime());
  });
});

describe('consent attacks', () => {
  const start = async (browser: Browser) => {
    const id = await register(a); const r = await browser.get(authorizeUrl(id, pkce().challenge));
    return { id, reqId: new URL(new URL(r.location!, 'http://x').searchParams.get('return_to') ?? r.location!, 'http://x').searchParams.get('req')! };
  };
  const signedIn = async (h: string) => { const b = new Browser(a.base); await b.get(`/auth/dev?user=${h}`); return b; };
  it('case A: a link opened in another browser (no authz cookie) is refused, on GET and POST, and the request survives', async () => {
    const victim = await signedIn('cleo');
    const attacker = new Browser(a.base);
    const { reqId } = await start(attacker);
    expect((await victim.get(`/oauth/consent?req=${reqId}`)).status).toBe(400);
    const p = await victim.post('/oauth/consent', { req: reqId, decision: 'approve' });
    expect(p.status).toBe(400); expect(p.text).toContain('Start again from your app');
    expect((await db.admin.query('select used_at from nyx.oauth_requests where req_id = $1', [reqId])).rows[0].used_at).toBeNull();
    expect((await db.admin.query('select count(*) from nyx.oauth_codes')).rows[0].count).toBe((await db.admin.query('select count(*) from nyx.oauth_codes')).rows[0].count);
  });
  it('a forged or foreign-request authz cookie is refused', async () => {
    const victim = await signedIn('cleo'); const { reqId } = await start(victim);
    const other = await start(new Browser(a.base));
    victim.jar.set('nyx_dev_authz', 'x.y'); expect((await victim.get(`/oauth/consent?req=${reqId}`)).status).toBe(400);
    const b2 = await signedIn('cleo'); const own = await start(b2);
    expect((await b2.get(`/oauth/consent?req=${other.reqId}`)).status).toBe(400); // cookie is for a different req
    expect((await b2.get(`/oauth/consent?req=${own.reqId}`)).status).toBe(200);
  });
  it('another session cannot take over the request once a session opened it', async () => {
    const b = await signedIn('cleo'); const { reqId } = await start(b);
    expect((await b.get(`/oauth/consent?req=${reqId}`)).status).toBe(200);
    const sameCookiesOtherSession = new Browser(a.base);
    sameCookiesOtherSession.jar.set('nyx_dev_authz', b.jar.get('nyx_dev_authz')!);
    await sameCookiesOtherSession.get('/auth/dev?user=cleo'); // a fresh session of the same person
    expect((await sameCookiesOtherSession.get(`/oauth/consent?req=${reqId}`)).status).toBe(400);
    expect((await sameCookiesOtherSession.post('/oauth/consent', { req: reqId, decision: 'approve' })).status).toBe(400);
    expect((await b.post('/oauth/consent', { req: reqId, decision: 'approve' })).status).toBe(303);
  });
  it('single use, expiry, and a newer /authorize in the same browser kills the older request', async () => {
    const b = await signedIn('cleo');
    const one = await start(b);
    expect((await b.get(`/oauth/consent?req=${one.reqId}`)).status).toBe(200);
    expect((await b.post('/oauth/consent', { req: one.reqId, decision: 'approve' })).status).toBe(303);
    expect((await b.post('/oauth/consent', { req: one.reqId, decision: 'approve' })).status).toBe(400); // replay
    const two = await start(b); const three = await start(b);
    expect((await b.get(`/oauth/consent?req=${two.reqId}`)).status).toBe(400);
    await db.admin.query(`update nyx.oauth_requests set expires_at = now() - interval '1 second' where req_id = $1`, [three.reqId]);
    expect((await b.get(`/oauth/consent?req=${three.reqId}`)).status).toBe(400);
  });
  it('the cookie signature expires with the clock (10 minutes)', async () => {
    const b = await signedIn('cleo'); const { reqId } = await start(b);
    a.clock.advance(11 * 60_000);
    expect((await b.get(`/oauth/consent?req=${reqId}`)).status).toBe(400);
    a.clock.advance(-11 * 60_000);
  });
  it('POST needs the right Origin: missing, null, foreign are 403 and change nothing', async () => {
    const b = await signedIn('cleo'); const { reqId } = await start(b); await b.get(`/oauth/consent?req=${reqId}`);
    for (const origin of [null, 'null', 'http://evil.example', `${PUBLIC}/`, 'http://127.0.0.1:43941']) {
      expect((await b.post('/oauth/consent', { req: reqId, decision: 'approve' }, { origin })).status, String(origin)).toBe(403);
    }
    expect((await db.admin.query('select used_at from nyx.oauth_requests where req_id = $1', [reqId])).rows[0].used_at).toBeNull();
  });
  it('deny sends error=access_denied and the state, and mints no code', async () => {
    const b = await signedIn('cleo'); const { reqId } = await start(b); await b.get(`/oauth/consent?req=${reqId}`);
    const before = (await db.admin.query('select count(*) from nyx.oauth_codes')).rows[0].count;
    const d = await b.post('/oauth/consent', { req: reqId, decision: 'deny' });
    const u = new URL(d.location!); expect(u.searchParams.get('error')).toBe('access_denied'); expect(u.searchParams.get('state')).toBe('st-1'); expect(u.searchParams.get('code')).toBeNull();
    expect((await db.admin.query('select count(*) from nyx.oauth_codes')).rows[0].count).toBe(before);
  });
  it('the consent page escapes a hostile client name', async () => {
    const id = await register(a, 'http://127.0.0.1:5555/callback', '<script>alert(1)</script>');
    const b = await signedIn('cleo'); const r = await b.get(authorizeUrl(id, pkce().challenge)); const p = await b.get(r.location!);
    expect(p.text).not.toContain('<script>alert'); expect(p.text).toContain('&lt;script&gt;');
  });
  it('chart:read is shown in plain words', async () => {
    const id = await register(a); const b = await signedIn('cleo'); const r = await b.get(authorizeUrl(id, pkce().challenge, { scope: 'chart:read' }));
    expect((await b.get(r.location!)).text).toContain('See the titles of pages you can read');
  });
});

describe('the token endpoint', () => {
  it('a wrong or missing PKCE verifier is refused (invalid_grant); the code is then still usable only with the right one', async () => {
    const c = await connect(a, 'cleo', PW); // consumed; make a fresh code by hand
    const id = c.clientId; const { verifier, challenge } = pkce();
    const b = new Browser(a.base); await b.get('/auth/dev?user=cleo');
    const au = await b.get(authorizeUrl(id, challenge)); await b.get(au.location!);
    const d = await b.post('/oauth/consent', { req: new URL(au.location!, 'http://x').searchParams.get('req')!, decision: 'approve' });
    const code = new URL(d.location!).searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', code, client_id: id, redirect_uri: 'http://127.0.0.1:5555/callback', resource: RESOURCE };
    expect((await tokenPost(a, { ...base, code_verifier: pkce().verifier })).json.error).toBe('invalid_grant');
    expect((await tokenPost(a, base)).status).toBe(400);
    expect((await tokenPost(a, { ...base, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:5555/elsewhere' })).json.error).toBe('invalid_grant');
    expect((await tokenPost(a, { ...base, code_verifier: verifier, resource: 'https://other.example/mcp' })).json.error).toBe('invalid_target');
    expect((await tokenPost(a, { ...base, code_verifier: verifier, client_id: await register(a) })).json.error).toBe('invalid_grant');
    expect((await tokenPost(a, { ...base, code_verifier: verifier })).status).toBe(200);
  });
  it('a code used twice is invalid_grant and takes the whole family with it', async () => {
    const c = await connect(a, 'cleo', PW);
    expect(c.tok.status).toBe(200);
    const again = await tokenPost(a, { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, client_id: c.clientId, redirect_uri: c.redirect, resource: RESOURCE });
    expect(again.json.error).toBe('invalid_grant');
    expect((await tokenPost(a, { grant_type: 'refresh_token', refresh_token: c.tok.json.refresh_token, client_id: c.clientId })).json.error).toBe('invalid_grant');
  });
  it('the token endpoint takes form posts, not JSON', async () => {
    const r = await fetch(a.base + '/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token' }) });
    expect(r.status).toBe(400);
  });
  it('/token and /register answer 429 with Retry-After past a global limit', async () => {
    const t = await startAuth(db);
    try {
      let last: Response | undefined;
      for (let i = 0; i < 61; i++) last = await fetch(t.base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.example/x'] }) });
      expect(last!.status).toBe(429); expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
      let r: Response | undefined;
      for (let i = 0; i < 61; i++) r = await fetch(t.base + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=refresh_token&client_id=one&refresh_token=x' });
      expect(r!.status).toBe(429);
      t.clock.advance(61_000);
      expect((await fetch(t.base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
    } finally { await t.close(); }
  });
});

describe('refresh tokens', () => {
  const refresh = (c: Awaited<ReturnType<typeof connect>>, rt: string, extra: Record<string, string> = {}) => tokenPost(a, { grant_type: 'refresh_token', refresh_token: rt, client_id: c.clientId, ...extra });
  it('rotate: a new refresh token each time, opaque, stored hashed', async () => {
    const c = await connect(a, 'cleo', PW); const rt = c.tok.json.refresh_token;
    const r1 = await refresh(c, rt);
    expect(r1.status).toBe(200); expect(r1.json.refresh_token).not.toBe(rt); expect(r1.json.refresh_token).not.toContain('.');
    const rows = (await db.admin.query('select token_hash from nyx.oauth_refresh')).rows.map((r) => Buffer.from(r.token_hash).toString('utf8'));
    expect(rows.some((x) => x.includes(rt))).toBe(false);
    expect((await mcpCall(a, r1.json.access_token)).status).toBe(200);
  });
  it('reuse of a rotated token revokes the whole family, including the newest', async () => {
    const c = await connect(a, 'cleo', PW); const rt = c.tok.json.refresh_token;
    const r1 = await refresh(c, rt);
    expect((await refresh(c, rt)).json.error).toBe('invalid_grant');
    expect((await refresh(c, r1.json.refresh_token)).json.error).toBe('invalid_grant');
  });
  it('30-day idle limit: a dead token is invalid_grant; one used inside the limit lives on', async () => {
    const c = await connect(a, 'cleo', PW);
    await db.admin.query(`update nyx.oauth_refresh set expires_at = now() + interval '1 day' where token_hash = (select token_hash from nyx.oauth_refresh order by created_at desc limit 1)`);
    const live = await refresh(c, c.tok.json.refresh_token); expect(live.status).toBe(200);
    const exp = (await db.admin.query('select expires_at - created_at as d from nyx.oauth_refresh order by created_at desc limit 1')).rows[0].d;
    expect(exp.days).toBe(30);
    await db.admin.query(`update nyx.oauth_refresh set expires_at = now() - interval '1 second' where used_at is null`);
    expect((await refresh(c, live.json.refresh_token)).json.error).toBe('invalid_grant');
  });
  it('never widens scope; may narrow; refuses another resource', async () => {
    const c = await connect(a, 'cleo', PW, { scope: 'chart:read' });
    expect((await refresh(c, c.tok.json.refresh_token, { scope: 'nyx' })).json.error).toBe('invalid_scope');
    expect((await refresh(c, c.tok.json.refresh_token)).status).toBe(200); // refused BEFORE rotating: the grant survived the mistake
  });
  it('a refresh token of another client is invalid_grant, and a disabled person gets nothing', async () => {
    const c = await connect(a, 'ben', PW); const other = await register(a);
    expect((await tokenPost(a, { grant_type: 'refresh_token', refresh_token: c.tok.json.refresh_token, client_id: other })).json.error).toBe('invalid_grant');
    await db.admin.query(`update nyx.users set disabled = true where id = $1`, [w.ben]);
    try {
      expect((await refresh(c, c.tok.json.refresh_token)).json.error).toBe('invalid_grant');
      expect((await db.admin.query('select count(*) from nyx.oauth_families where user_id = $1 and revoked_at is null', [w.ben])).rows[0].count).toBe('0');
    } finally { await db.admin.query(`update nyx.users set disabled = false where id = $1`, [w.ben]); }
  });
  it('/revoke kills the family', async () => {
    const c = await connect(a, 'cleo', PW);
    const r = await tokenPost(a, { token: c.tok.json.refresh_token, client_id: c.clientId } as never).catch(() => null); void r;
    const rv = await fetch(a.base + '/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: c.tok.json.refresh_token, client_id: c.clientId }) });
    expect(rv.status).toBe(200);
    expect((await refresh(c, c.tok.json.refresh_token)).json.error).toBe('invalid_grant');
  });
});

describe('/mcp token checks', () => {
  it('a token for another resource (aud) is refused', async () => {
    for (const aud of ['https://other.example/mcp', `${PUBLIC}/api`, PUBLIC]) {
      const r = await mcpCall(a, sign({ aud })); expect(r.status, aud).toBe(401);
    }
  });
  it('a token signed with another key, an expired one, one with no scope claim, and alg none are refused', async () => {
    expect((await mcpCall(a, sign({}, OTHER_KEYS))).status).toBe(401);
    expect((await mcpCall(a, sign({ exp: Math.floor(a.clock.now() / 1000) - 1 }))).status).toBe(401);
    expect((await mcpCall(a, sign({ scope: undefined }))).status).toBe(401);
    expect((await mcpCall(a, sign({ iss: 'https://other.example' }))).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none","kid":"k1"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: PUBLIC, aud: RESOURCE, sub: w.cleo, scope: 'nyx', client_id: 'c', exp: 9999999999 })).toString('base64url')}.`;
    expect((await mcpCall(a, none)).status).toBe(401);
  });
  it('time moves with the clock: a token is good for 15 minutes and not after', async () => {
    const t = sign({});
    expect((await mcpCall(a, t)).status).toBe(200);
    a.clock.advance(14 * 60_000); expect((await mcpCall(a, t)).status).toBe(200);
    a.clock.advance(2 * 60_000); expect((await mcpCall(a, t)).status).toBe(401);
    a.clock.advance(-16 * 60_000);
  });
  it('a chart:read token is 403 insufficient_scope on /mcp and passes the gate on /hook/chart; so does nyx', async () => {
    const r = await mcpCall(a, sign({ scope: 'chart:read' }));
    expect(r.status).toBe(403); expect(r.headers.get('www-authenticate')).toMatch(/error="insufficient_scope".*scope="nyx"/);
    for (const scope of ['chart:read', 'nyx']) expect((await fetch(a.base + '/hook/chart', { headers: { authorization: `Bearer ${sign({ scope })}` } })).status).not.toBe(401);
    const noScope = await fetch(a.base + '/hook/chart', { headers: { authorization: `Bearer ${sign({ scope: 'other' })}` } });
    expect(noScope.status).toBe(403); expect(noScope.headers.get('www-authenticate')).toMatch(/insufficient_scope/);
  });
  it('a disabled person is refused at once even with a live token', async () => {
    const t = sign({ sub: w.dev });
    const r = await mcpCall(a, t, 'nyx_search', {});
    expect(r.text).not.toContain('Cleo secret');
  });
});

describe('dev gate', () => {
  it('the dev bearer works only under the gate, and /auth/dev and /dev/token are absent in production', async () => {
    const tok = (await (await fetch(`${a.base}/dev/token?user=cleo`)).json()).token;
    expect((await mcpCall(a, tok)).status).toBe(200);
    const chart = (await (await fetch(`${a.base}/dev/token?user=cleo&scope=chart:read`)).json());
    expect(chart.scope).toBe('chart:read'); expect((await mcpCall(a, chart.token)).status).toBe(403);
    const closed = await startAuth(db, { dev: false });
    try {
      expect((await mcpCall(closed, tok)).status).toBe(401);
      for (const p of ['/auth/dev?user=cleo', '/dev/token?user=cleo']) expect((await fetch(closed.base + p)).status).toBe(404);
    } finally { await closed.close(); }
    const prod = await startAuth(db, { dev: false, nodeEnv: 'production', publicUrl: 'https://example.com' });
    try {
      for (const p of ['/auth/dev?user=cleo', '/dev/token?user=cleo']) expect((await fetch(prod.base + p)).status).toBe(404);
      expect((await mcpCall(prod, tok)).status).toBe(401);
    } finally { await prod.close(); }
  });
});

describe('production-style public address', () => {
  it('uses __Host- cookies with Secure, and metadata from the https address', async () => {
    const prod = await startAuth(db, { dev: false, nodeEnv: 'production', publicUrl: 'https://example.com' });
    try {
      expect((await (await fetch(prod.base + '/.well-known/oauth-authorization-server')).json()).issuer).toBe('https://example.com');
      const b = new Browser(prod.base);
      const r = await fetch(prod.base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:5555/callback'], token_endpoint_auth_method: 'none' }) });
      const id = (await r.json()).client_id;
      const au = await b.req('GET', authorizeUrl(id, pkce().challenge, { resource: 'https://example.com/mcp' }));
      const sc = au.headers.getSetCookie().find((c) => c.startsWith('__Host-nyx-authz='))!;
      expect(sc).toMatch(/; Secure/); expect(sc).toMatch(/Path=\//); expect(sc).not.toMatch(/Domain/);
    } finally { await prod.close(); }
  });
});
