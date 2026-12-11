import { createPublicKey, createHash, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import type http from 'node:http';
import { withUser } from './db.ts';
import { type Deps, redirect } from './deps.ts';
import { clearCookie, parseCookies, safeReturnTo, sessionCookie } from './http.ts';
import { shortCookie, signValue, verifyValue } from './signed-cookie.ts';
import { orgSignIn } from './org-sign-in.ts';
import { signIn } from './session.ts';

/** Google proves who someone is, nothing more: no Google token ever reaches /mcp. */
interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
const TIMEOUT = 5000;
const FAIL = '/sign-in?e=not_allowed';

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT), redirect: 'error' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export function createGoogle(d: Deps) {
  const provider = d.oidc ?? d.google;
  const discoveryUrl = d.oidc ? d.oidc.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration' : d.google?.discoveryUrl;
  let disc: { at: number; v: Discovery } | undefined;
  const discovery = async (): Promise<Discovery> => {
    if (disc && d.clock.now() - disc.at < 3_600_000) return disc.v;
    const v = await getJson(discoveryUrl!) as Discovery;
    if (![v.issuer, v.authorization_endpoint, v.token_endpoint, v.jwks_uri].every((x) => typeof x === 'string')) throw new Error('bad discovery');
    if (d.oidc && (v.issuer !== d.oidc.issuer || (v.issuer.startsWith('https:') &&
        [v.authorization_endpoint,v.token_endpoint,v.jwks_uri].some(endpoint => new URL(endpoint).protocol !== 'https:')))) throw new Error('invalid issuer metadata');
    disc = { at: d.clock.now(), v };
    return v;
  };
  const redirectUri = `${d.origin}/auth/${d.oidc ? 'oidc' : 'google'}/callback`;
  const loginClear = () => shortCookie(d.login.name, '', d.login.secure, 0);
  const fail = (res: http.ServerResponse) => redirect(res, 303, FAIL, { 'set-cookie': loginClear() });

  async function start(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (!provider || req.method !== 'GET') return fail(res);
    let disc: Discovery;
    try { disc = await discovery(); } catch { return fail(res); }
    const state = randomBytes(24).toString('base64url'), nonce = randomBytes(24).toString('base64url'), verifier = randomBytes(48).toString('base64url');
    const returnTo = safeReturnTo(url.searchParams.get('return_to'));
    const cookie = shortCookie(d.login.name, signValue(d.cookieKey, 'login', { s: state, n: nonce, v: verifier, r: returnTo }, 10 * 60_000, d.clock), d.login.secure, 600);
    const to = new URL(disc.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: provider.clientId, redirect_uri: redirectUri, scope: d.oidc ? 'openid' : 'openid email profile', state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })) to.searchParams.set(k, v);
    return redirect(res, 302, to.href, { 'set-cookie': cookie });
  }

  /** The claims of a signed id_token that passes every check, or null. */
  async function checkIdToken(idToken: string, disc: Discovery, nonce: string): Promise<{ sub: string; email: string; name: string } | null> {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (head.alg !== 'RS256') return null;
    const jwks = await getJson(disc.jwks_uri) as { keys: any[] };
    const jwk = jwks.keys.find((k) => k.kid === head.kid && k.kty === 'RSA');
    if (!jwk) return null;
    if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) return null;
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const issOk = p.iss === disc.issuer || (!d.oidc && disc.issuer === 'https://accounts.google.com' && p.iss === 'accounts.google.com');
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
    if (!issOk || !aud.includes(provider!.clientId) || (aud.length > 1 && p.azp !== provider!.clientId)) return null;
    if (typeof p.exp !== 'number' || p.exp <= Math.floor(d.clock.now() / 1000)) return null;
    const a = Buffer.from(String(p.nonce ?? '')), b = Buffer.from(nonce);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    if (d.oidc) return typeof p.sub === 'string' && p.sub ? { sub: p.sub, email: '', name: '' } : null;
    if (p.email_verified !== true && p.email_verified !== 'true') return null;
    if (typeof p.sub !== 'string' || !p.sub || typeof p.email !== 'string') return null;
    return { sub: p.sub, email: p.email.toLowerCase(), name: typeof p.name === 'string' && p.name ? p.name : p.email.split('@')[0] };
  }

  async function callback(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (!provider || req.method !== 'GET') return fail(res);
    try {
      const c = verifyValue(d.cookieKey, 'login', parseCookies(req.headers.cookie).get(d.login.name), d.clock);
      const state = url.searchParams.get('state') ?? '', code = url.searchParams.get('code') ?? '';
      if (!c || url.searchParams.has('error') || !code) return fail(res);
      const sa = Buffer.from(state), sb = Buffer.from(String(c.s));
      if (sa.length !== sb.length || !timingSafeEqual(sa, sb)) return fail(res);
      const disc = await discovery();
      const tok = await getJson(disc.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: provider.clientId, client_secret: provider.clientSecret, redirect_uri: redirectUri, code_verifier: String(c.v) }) });
      const who = typeof tok.id_token === 'string' ? await checkIdToken(tok.id_token, disc, String(c.n)) : null;
      if (!who || (!d.oidc && !d.allowedEmails.has(who.email))) return fail(res); // the list is checked at every sign-in, so removing an address closes the door
      const previous = parseCookies(req.headers.cookie).get(d.session.name);
      let sid: string | null;
      if (d.oidc) {
        sid = await orgSignIn(d.pool,d.oidc.org,disc.issuer,who.sub,previous);
      } else {
        const local = who.email.split('@')[0].toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'user';
        const uid = await withUser(d.pool, null, async cl => (await cl.query('select nyx.identity_create($1,$2,$3,$4,$5) as u',
          ['google',who.sub,who.email,local,who.name])).rows[0].u);
        sid = uid ? await signIn(d.pool,uid,previous) : null;
      }
      if (!sid) return fail(res);
      return redirect(res, 302, safeReturnTo(String(c.r)), { 'set-cookie': [sessionCookie(d.session, sid), loginClear()] });
    } catch {
      console.error('OIDC sign-in failed');
      return fail(res);
    }
  }
  return { start, callback };
}
export { clearCookie };
