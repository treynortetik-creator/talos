import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import http from 'node:http';

/** A local OIDC provider standing in for Google: discovery, JWKS and a token endpoint that returns whatever id_token the test asks for. Never the real thing. */
export interface Stub {
  url: string; clientId: string; clientSecret: string;
  /** Claims to merge into the next id_token (undefined removes a claim); `signWith` picks another key; `alg` changes the header alg. */
  next: { claims?: Record<string, unknown>; badKey?: boolean; alg?: string };
  /** The nonce and challenge the core sent, captured from the authorize redirect by the test. */
  expect: { nonce: string; challenge: string };
  tokenCalls: number;
  close(): Promise<void>;
}

export async function startStub(): Promise<Stub> {
  const good = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const bad = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...good.publicKey.export({ format: 'jwk' }), kid: 'stub-1', alg: 'RS256', use: 'sig' };
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const stub = { url: '', clientId: 'stub-client-id', clientSecret: 'stub-client-secret', next: {} as Stub['next'], expect: { nonce: '', challenge: '' }, tokenCalls: 0 } as Stub;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const json = (o: unknown, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: stub.url, authorization_endpoint: `${stub.url}/authorize`, token_endpoint: `${stub.url}/token`, jwks_uri: `${stub.url}/jwks` });
    if (u.pathname === '/jwks') return json({ keys: [jwk] });
    if (u.pathname === '/token' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
        stub.tokenCalls++;
        const f = new URLSearchParams(body);
        if (f.get('client_secret') !== stub.clientSecret || f.get('client_id') !== stub.clientId) return json({ error: 'invalid_client' }, 401);
        if (createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== stub.expect.challenge) return json({ error: 'invalid_grant' }, 400);
        const now = Math.floor(Date.now() / 1000);
        const claims: Record<string, unknown> = { iss: stub.url, aud: stub.clientId, sub: 'sub-owner-1', email: 'owner@example.com', email_verified: true, name: 'Owner Person', nonce: stub.expect.nonce, iat: now, exp: 4_000_000_000, ...stub.next.claims };
        for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
        const head = b64({ alg: stub.next.alg ?? 'RS256', kid: 'stub-1', typ: 'JWT' });
        const data = `${head}.${b64(claims)}`;
        const sig = stub.next.alg === 'none' ? '' : sign('RSA-SHA256', Buffer.from(data), (stub.next.badKey ? bad : good).privateKey).toString('base64url');
        json({ access_token: 'never-used', id_token: `${data}.${sig}`, token_type: 'Bearer' });
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  stub.url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  stub.close = () => new Promise((r) => srv.close(() => r()));
  return stub;
}
