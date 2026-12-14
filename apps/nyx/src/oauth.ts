import { randomBytes, randomUUID } from 'node:crypto';
import type http from 'node:http';
import express from 'express';
import type { Request, Response } from 'express';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError, ServerError, TooManyRequestsError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { hostedRead, requireActiveGrant } from './hosted-read.ts';
import { ApiError, sendError } from './http.ts';
import { withUser } from './db.ts';
import { type Deps, clientIp, sha256 } from './deps.ts';
import { authzCookieValue, newReqId, signInUrl, startAgain } from './consent.ts';
import { ACCESS_TTL_SECONDS } from './jwt.ts';
import { FixedWindow, KeyedWindows } from './limits.ts';
import { sessionOf } from './deps.ts';

export const SCOPES = ['nyx', 'chart:read'];
const scopesFor = (d: Deps) => d.relayCallbacks.length ? [...SCOPES, 'pages:read'] : SCOPES;
export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
/** Claude's callback after its announced move to claude.com; Anthropic asks servers to allow both. */
export const CLAUDE_COM_CALLBACK = 'https://claude.com/api/mcp/auth_callback';
/** The loopback host names a redirect may use, exactly as URL parsing gives them. */
export const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The only redirect addresses Nyx will ever send a code to: the exact Claude (claude.ai or claude.com) or a configured relay callback, or loopback HTTP. */
export function redirectAllowed(uri: string, relayCallbacks: readonly string[] = []): boolean {
  if (uri === CLAUDE_CALLBACK || uri === CLAUDE_COM_CALLBACK || relayCallbacks.includes(uri)) return true;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === 'http:' && LOOPBACK.has(u.hostname) && !u.username && !u.password && !u.hash && !u.search && u.pathname.startsWith('/') && uri === u.href;
}

/** A client is cut off once any address it registered is no longer allowed. Registration accepts only allowed addresses, so this happens only
 *  when its relay leaves NYX_RELAY_CALLBACK: then every grant it holds (any scope) stops at once, and its codes and refresh tokens are refused. */
export const clientCutOff = (uris: readonly string[] | null | undefined, relayCallbacks: readonly string[]) => !!uris?.some((u) => !redirectAllowed(u, relayCallbacks));

const cleanName = (s: unknown) => (typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 100) : '') || 'An app';

const hashToken = (t: string) => sha256(t);

export class NyxProvider implements OAuthServerProvider {
  private d: Deps;
  constructor(d: Deps) { this.d = d; }

  get clientsStore(): OAuthRegisteredClientsStore {
    const d = this.d;
    return {
      getClient: async (id) => {
        if (typeof id !== 'string' || id.length > 100) return undefined;
        const r = await withUser(d.pool, null, async (c) => (await c.query('select * from nyx.oauth_client_get($1)', [id])).rows[0]);
        if (!r) return undefined;
        return { client_id: id, redirect_uris: r.redirect_uris, client_name: r.client_name, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } as OAuthClientInformationFull;
      },
      registerClient: async (info) => {
        const x = info as OAuthClientInformationFull;
        // Public clients only. Everything else is refused here, so nothing unusual is ever stored.
        if (x.token_endpoint_auth_method !== undefined && x.token_endpoint_auth_method !== 'none') throw new InvalidClientMetadataError('Only public clients (token_endpoint_auth_method none) are accepted.');
        if (x.grant_types && !x.grant_types.every((g) => g === 'authorization_code' || g === 'refresh_token')) throw new InvalidClientMetadataError('Unsupported grant_types.');
        if (x.response_types && !x.response_types.every((g) => g === 'code')) throw new InvalidClientMetadataError('Unsupported response_types.');
        const uris = x.redirect_uris.map(String);
        if (uris.length < 1 || uris.length > 5 || !uris.every(uri => redirectAllowed(uri, d.relayCallbacks))) throw new InvalidClientMetadataError('Each redirect_uri must be a permitted callback address.');
        // One relay per client: the /read gate keys a grant to its client's relay, so a client naming two could outlive dropping one.
        if (uris.filter((uri) => d.relayCallbacks.includes(uri)).length > 1) throw new InvalidClientMetadataError('A client may name at most one relay callback.');
        const name = cleanName(x.client_name);
        try {
          await withUser(d.pool, null, (c) => c.query('select nyx.oauth_client_put($1,$2,$3)', [x.client_id, uris, name]));
        } catch (e) {
          if ((e as { code?: string }).code === 'NX429') throw new TooManyRequestsError('Too many clients are registered right now.');
          throw e;
        }
        return { client_id: x.client_id, client_id_issued_at: x.client_id_issued_at, redirect_uris: uris, client_name: name, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } as OAuthClientInformationFull;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const d = this.d;
    if (!redirectAllowed(params.redirectUri, d.relayCallbacks)) throw new InvalidRequestError('Unregistered redirect_uri');
    if (!params.resource) throw new InvalidTargetError('The resource parameter is required.');
    if (params.resource.href.replace(/\/$/, '') !== d.resource || params.resource.hash) throw new InvalidTargetError('Unknown resource.');
    const scopes = params.scopes && params.scopes.length ? params.scopes : ['nyx'];
    if (!scopes.every((s) => scopesFor(d).includes(s))) throw new InvalidScopeError('Unknown scope.');
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.codeChallenge)) throw new InvalidRequestError('Bad code_challenge.');
    if (params.state !== undefined && params.state.length > 2048) throw new InvalidRequestError('state is too long.');
    const reqId = newReqId();
    const nonce = randomBytes(16).toString('base64url');
    try {
      await withUser(d.pool, null, (c) => c.query('select nyx.oauth_request_create($1,$2,$3,$4,$5,$6,$7,$8)',
        [reqId, client.client_id, params.redirectUri, params.codeChallenge, params.state ?? null, [...new Set(scopes)].join(' '), d.resource, sha256(nonce)]));
    } catch (e) {
      if ((e as { code?: string }).code === 'NX429') throw new TooManyRequestsError('Too many sign-in requests are waiting.');
      throw e;
    }
    const sess = await sessionOf(d, res.req);
    // The authorize cookie binds this request to this browser; a newer /authorize here replaces it (the older request is then dead).
    res.setHeader('set-cookie', authzCookieValue(d, reqId, nonce));
    res.setHeader('cache-control', 'no-store');
    res.redirect(302, sess ? `/oauth/consent?req=${reqId}` : signInUrl(reqId));
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const r = await withUser(this.d.pool, null, async (c) => (await c.query('select nyx.oauth_code_challenge($1,$2) as c', [hashToken(code), client.client_id])).rows[0].c as string | null);
    if (!r) throw new InvalidGrantError('Invalid or used code.');
    return r;
  }

  private mint(userId: string, clientId: string, scope: string, resource: string, refresh: string): { access_token: string; expires_in: number } {
    const now = Math.floor(this.d.clock.now() / 1000);
    const grant = this.d.oidc || scope.split(' ').includes('pages:read') ? hashToken(refresh).toString('hex') : undefined;
    return { access_token: this.d.keyring.sign({ iss: this.d.issuer, aud: resource, sub: userId, scope, client_id: clientId, grant, iat: now, exp: now + ACCESS_TTL_SECONDS, jti: randomUUID() }), expires_in: ACCESS_TTL_SECONDS };
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _v?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    if (resource && resource.href.replace(/\/$/, '') !== this.d.resource) throw new InvalidTargetError('Unknown resource.');
    if (clientCutOff(client.redirect_uris, this.d.relayCallbacks)) throw new InvalidGrantError('Invalid or used code.');
    const refresh = randomBytes(32).toString('base64url');
    const r = await withUser(this.d.pool, null, async (c) => (await c.query('select * from nyx.oauth_code_redeem($1,$2,$3,$4)', [hashToken(code), client.client_id, redirectUri ?? null, hashToken(refresh)])).rows[0] as { user_id: string; scope: string; resource: string } | undefined);
    if (!r) throw new InvalidGrantError('Invalid or used code.');
    return { ...this.mint(r.user_id, client.client_id, r.scope, r.resource, refresh), token_type: 'Bearer', refresh_token: refresh, scope: r.scope };
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    if (resource && resource.href.replace(/\/$/, '') !== this.d.resource) throw new InvalidTargetError('Unknown resource.');
    if (clientCutOff(client.redirect_uris, this.d.relayCallbacks)) throw new InvalidGrantError('Invalid refresh token.'); // checked before anything rotates
    const next = randomBytes(32).toString('base64url');
    let r: { user_id: string; scope: string; resource: string } | undefined;
    try {
      r = await withUser(this.d.pool, null, async (c) => (await c.query('select * from nyx.oauth_refresh_rotate($1,$2,$3,$4,$5)', [hashToken(refreshToken), client.client_id, hashToken(next), scopes && scopes.length ? scopes : null, [...this.d.allowedEmails]])).rows[0]);
    } catch (e) {
      if ((e as { code?: string }).code === 'NX422') throw new InvalidScopeError('Scope cannot be widened.'); // nothing was rotated
      throw e;
    }
    if (!r) throw new InvalidGrantError('Invalid refresh token.');
    const scope = scopes && scopes.length ? scopes.join(' ') : r.scope;
    return { ...this.mint(r.user_id, client.client_id, scope, r.resource, next), token_type: 'Bearer', refresh_token: next, scope };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const d = this.d;
    let info: AuthInfo | null = null;
    const p = d.keyring.verify(token, { issuer: d.issuer, audience: d.resource, clock: d.clock });
    if (d.oidc && (!p || typeof p.grant !== 'string' || !/^[0-9a-f]{64}$/.test(p.grant) ||
        !(await d.pool.query('select nyx_org.live_grant($1,$2,$3) as live',
          [d.oidc.org,p.sub,Buffer.from(p.grant,'hex')])).rows[0].live)) throw new InvalidTokenError('Invalid token.');
    if (p) info = { token, clientId: p.client_id, scopes: String(p.scope).split(' '), expiresAt: p.exp, resource: new URL(p.aud), extra: { userId: p.sub, grant: typeof p.grant === 'string' ? Buffer.from(p.grant, 'hex') : null } };
    else {
      // The dev bearer only exists while the dev gate is open.
      const dev = d.devVerifier ? await d.devVerifier.verify(token) : null;
      if (dev) info = { token, clientId: 'dev', scopes: [dev.scope ?? 'nyx'], expiresAt: dev.exp ?? Math.floor(d.clock.now() / 1000) + 60, resource: new URL(d.resource), extra: { userId: dev.userId } };
    }
    if (!info) throw new InvalidTokenError('Invalid token.');
    // Disabled, or a Google-only person no longer on the allow-list: 401, not an empty 200. A client whose relay left the list: 401 too, whatever the scope.
    const ok = await withUser(d.pool, null, async (c) => {
      if (!(await c.query('select nyx.person_ok($1,$2) as ok', [info!.extra!.userId, [...d.allowedEmails]])).rows[0].ok) return false;
      if (info!.clientId === 'dev') return true; // the dev bearer has no registered client
      const client = await c.query('select redirect_uris from nyx.oauth_client_get($1)', [info!.clientId]);
      return !clientCutOff(client.rows[0]?.redirect_uris as string[] | undefined, d.relayCallbacks);
    });
    if (!ok) throw new InvalidTokenError('Invalid token.');
    return info;
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await withUser(this.d.pool, null, (c) => c.query('select nyx.oauth_revoke($1,$2)', [hashToken(request.token), client.client_id]));
  }
}

const EXACT = new Set(['/read/search', '/read/open', '/mcp', '/hook/chart', '/authorize', '/token', '/register', '/revoke',
  '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']);
/** The paths the SDK's express app answers. Matching is exact (no case folding, no trailing slash) before express is ever reached. */
export const isOAuthPath = (path: string) => EXACT.has(path);

export function authServerMetadata(d: Deps) {
  return {
    issuer: d.issuer,
    authorization_endpoint: `${d.issuer}/authorize`,
    token_endpoint: `${d.issuer}/token`,
    registration_endpoint: `${d.issuer}/register`,
    revocation_endpoint: `${d.issuer}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: scopesFor(d),
    authorization_response_iss_parameter_supported: true,
  };
}
export const protectedResourceMetadata = (d: Deps) => ({ resource: d.resource, authorization_servers: [d.issuer], scopes_supported: d.relayCallbacks.length ? ['nyx', 'pages:read'] : ['nyx'], bearer_methods_supported: ['header'], resource_name: 'Nyx' });

export interface OAuthApp { handler: (req: http.IncomingMessage, res: http.ServerResponse) => void; provider: NyxProvider }

/** The SDK's router, our provider and our limits, as one express app for the OAuth paths and the two bearer-only paths. */
export function createOAuthApp(d: Deps, mcp: (req: Request, res: Response) => Promise<void>, hook: (req: Request, res: Response) => void): OAuthApp {
  const provider = new NyxProvider(d);
  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  const prmUrl = getOAuthProtectedResourceMetadataUrl(new URL(d.resource));

  const json = (body: unknown) => (_q: Request, res: Response) => { res.setHeader('cache-control', 'no-store'); res.json(body); };
  app.get('/.well-known/oauth-protected-resource', json(protectedResourceMetadata(d)));
  app.get('/.well-known/oauth-protected-resource/mcp', json(protectedResourceMetadata(d)));
  app.get('/.well-known/oauth-authorization-server', json(authServerMetadata(d)));

  // Limits (Update 6): a global window on /register and /token, one per client id on /token, and per address when the edge told us one.
  const regAll = new FixedWindow(60, 60_000, d.clock), tokAll = new FixedWindow(300, 60_000, d.clock);
  const regIp = new KeyedWindows(10, 60_000, d.clock), tokClient = new KeyedWindows(60, 60_000, d.clock), authAll = new FixedWindow(300, 60_000, d.clock);
  const tooMany = (res: Response, retryAfter: number) => { res.setHeader('retry-after', String(retryAfter)); res.status(429).json({ error: 'too_many_requests', error_description: 'Slow down.' }); };
  app.post('/register', (req, res, next) => {
    const ip = clientIp(d, req);
    const a = regAll.hit(); if (!a.ok) return tooMany(res, a.retryAfter);
    const b = ip ? regIp.hit(ip) : { ok: true, retryAfter: 0 }; if (!b.ok) return tooMany(res, b.retryAfter);
    next();
  });
  app.post('/token', express.urlencoded({ extended: false, limit: '16kb' }), (req, res, next) => {
    const a = tokAll.hit(); if (!a.ok) return tooMany(res, a.retryAfter);
    const cid = typeof req.body?.client_id === 'string' ? req.body.client_id.slice(0, 100) : '';
    const b = tokClient.hit(cid); if (!b.ok) return tooMany(res, b.retryAfter);
    next();
  });

  // /authorize: GET only. A bad client or redirect is a plain error page, never a redirect.
  app.use('/authorize', async (req, res, next) => {
    if (req.method !== 'GET') { res.status(405).set('allow', 'GET').end(); return; }
    const a = authAll.hit(); if (!a.ok) return tooMany(res, a.retryAfter);
    const id = typeof req.query.client_id === 'string' ? req.query.client_id : '';
    const uri = typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : undefined;
    const client = id ? await provider.clientsStore.getClient(id) : undefined;
    const target = uri ?? (client?.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
    const ok = client && target && redirectAllowed(target, d.relayCallbacks) &&
      client.redirect_uris.some(r => redirectUriMatches(target, r));
    if (!ok) return startAgain(res);
    next();
  });

  const off = { rateLimit: false as const };
  app.use(mcpAuthRouter({ provider, issuerUrl: new URL(d.issuer), baseUrl: new URL(d.issuer), resourceServerUrl: new URL(d.resource), scopesSupported: scopesFor(d),
    authorizationOptions: off, tokenOptions: off, clientRegistrationOptions: off, revocationOptions: off }));

  const bearer = (extra: { requiredScopes?: string[] }) => requireBearerAuth({ verifier: provider, requiredScopes: extra.requiredScopes ?? [], resourceMetadataUrl: prmUrl, expectedResource: new URL(d.resource) });
  // A cookie is never an identity here: nothing below reads one.
  const reads = ['/read/search', '/read/open'];
  app.use(reads, (_req, res, next) => {
    res.set('cache-control', 'private, no-store');
    if (!d.relayCallbacks.length) { res.sendStatus(404); return; }
    next();
  });
  app.get(reads, bearer({ requiredScopes: ['pages:read'] }), (req, res) => hostedRead(d, req, res));
  app.all(reads, (_req, res) => { res.set('allow', 'GET').sendStatus(405); });
  const anyOf = bearer({});
  // Scope nyx is the whole tool set. A pages:read grant (the hosted relay's) may also connect, as /read does: only while hosted relay access is on
  // and the grant is still live. The handler then gives it the two read tools only.
  app.all('/mcp', anyOf, async (req, res) => {
    const auth = (req as Request & { auth?: AuthInfo }).auth;
    const scopes = auth?.scopes ?? [];
    if (!scopes.includes('nyx')) {
      if (!scopes.includes('pages:read') || !d.relayCallbacks.length) {
        res.set('www-authenticate', `Bearer error="insufficient_scope", scope="nyx", resource_metadata="${prmUrl}"`);
        res.status(403).json({ error: 'insufficient_scope' });
        return;
      }
      try {
        await withUser(d.pool, auth!.extra!.userId as string, c => requireActiveGrant(c, d, auth!));
      } catch (error) {
        if (error instanceof ApiError) return sendError(res, error);
        throw error;
      }
    }
    void mcp(req, res);
  });
  app.all('/hook/chart', anyOf, (req, res) => {
    const scopes = (req as Request & { auth?: AuthInfo }).auth?.scopes ?? [];
    if (!scopes.includes('nyx') && !scopes.includes('chart:read')) {
      res.set('www-authenticate', `Bearer error="insufficient_scope", scope="chart:read", resource_metadata="${prmUrl}"`);
      res.status(403).json({ error: 'insufficient_scope' });
      return;
    }
    hook(req, res);
  });
  app.use((_req, _res, next) => next(new ServerError('not found')));
  app.use((err: unknown, _req: Request, res: Response, _next: unknown) => { if (!res.headersSent) res.status(500).json({ error: 'server_error' }); else res.end(); console.error('oauth request failed:', (err as Error)?.message); });
  return { handler: app as unknown as OAuthApp['handler'], provider };
}
