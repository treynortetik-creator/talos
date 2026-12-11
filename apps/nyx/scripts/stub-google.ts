// A stand-in for Google, for the local Railway-shaped stack ONLY (docker-compose.railway.local.yml). It is not in any image that deploys.
// Behaves like a provider that signs in whoever `login_hint` names (default owner@example.com), with a verified address.
//   browser side: GET /authorize -> 302 back to redirect_uri with a code and the state
//   server side:  discovery, JWKS and POST /token (checks the client secret and the PKCE verifier, returns a signed id_token with the nonce)
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import http from 'node:http';

const PORT = Number(process.env.STUB_PORT ?? 43961);
const INTERNAL = process.env.STUB_INTERNAL_URL ?? `http://stub-google:${PORT}`; // what the core calls (also the issuer)
const BROWSER = process.env.STUB_BROWSER_URL ?? `http://127.0.0.1:${PORT}`; // what the person's browser opens
const CLIENT_ID = process.env.STUB_CLIENT_ID ?? 'stub-client-id', CLIENT_SECRET = process.env.STUB_CLIENT_SECRET ?? 'stub-client-secret';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: 'stub-1', alg: 'RS256', use: 'sig' };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const codes = new Map<string, { nonce: string; challenge: string; email: string }>();

http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  const json = (o: unknown, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: INTERNAL, authorization_endpoint: `${BROWSER}/authorize`, token_endpoint: `${INTERNAL}/token`, jwks_uri: `${INTERNAL}/jwks` });
  if (u.pathname === '/jwks') return json({ keys: [jwk] });
  if (u.pathname === '/authorize') {
    const code = randomBytes(12).toString('hex');
    codes.set(code, { nonce: u.searchParams.get('nonce') ?? '', challenge: u.searchParams.get('code_challenge') ?? '', email: u.searchParams.get('login_hint') ?? 'owner@example.com' });
    const back = new URL(u.searchParams.get('redirect_uri') ?? '');
    back.searchParams.set('code', code); back.searchParams.set('state', u.searchParams.get('state') ?? '');
    res.writeHead(302, { location: back.toString() }); return void res.end();
  }
  if (u.pathname === '/token' && req.method === 'POST') {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const f = new URLSearchParams(body);
      const c = codes.get(f.get('code') ?? '');
      if (f.get('client_secret') !== CLIENT_SECRET || f.get('client_id') !== CLIENT_ID) return json({ error: 'invalid_client' }, 401);
      if (!c || createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return json({ error: 'invalid_grant' }, 400);
      codes.delete(f.get('code')!);
      const now = Math.floor(Date.now() / 1000);
      const data = `${b64({ alg: 'RS256', kid: 'stub-1', typ: 'JWT' })}.${b64({ iss: INTERNAL, aud: CLIENT_ID, sub: `sub-${createHash('sha256').update(c.email).digest('hex').slice(0, 12)}`, email: c.email, email_verified: true, name: c.email.split('@')[0], nonce: c.nonce, iat: now, exp: now + 3600 })}`;
      json({ access_token: 'never-used', id_token: `${data}.${sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url')}`, token_type: 'Bearer' });
    });
    return;
  }
  res.writeHead(404); res.end();
}).listen(PORT, '0.0.0.0', () => console.log(`stub google listening on ${PORT}`));
