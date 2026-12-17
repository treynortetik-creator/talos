import http from 'node:http';
import type pg from 'pg';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomBytes } from 'node:crypto';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { DevTokenAuth, TokenVerifier } from './auth.ts';
import { type Clock, systemClock } from './clock.ts';
import { createAccounts } from './accounts.ts';
import { handleConsent } from './consent.ts';
import type { Deps } from './deps.ts';
import { createGoogle } from './google.ts';
import { Keyring } from './jwt.ts';
import { sweepAllowlist } from './allowlist.ts';
import { createOAuthApp, isOAuthPath } from './oauth.ts';
import { clientIp } from './deps.ts';
import { handleApi } from './api.ts';
import { ApiError, cookieConfig, isLoopbackPeer, sendError, sendJson, parseCookies, clearCookie, readBody } from './http.ts';
import { ImportService, type ImportsConfig } from './imports.ts';
import { KeyedWindows, normAddr } from './limits.ts';
import { endSession } from './session.ts';
import { makePool, withUser } from './db.ts';
import { startPurgeTimer } from './purge.ts';
import { startExpireTimer } from './expire.ts';
import { buildMcpServer } from './mcp.ts';
import { EDGE_ROUTES_HASH } from './edge.ts';
import { liveFeatures } from './live-features.ts';
import { MODEL_KEY_RE, teiModelApi, startEmbedJob, type SemanticConfig } from './semantic.ts';

export interface ServerOptions {
  pool: pg.Pool;
  /** Kept for callers that pass the dev verifier twice; the dev gate decides whether it is used at all. */
  verifier?: TokenVerifier;
  dev?: { auth: DevTokenAuth; enabled: boolean };
  /** The one public address (NYX_PUBLIC_URL). Cookie names, Secure flags, the Origin check, the issuer and the resource come from it, never from Host. */
  publicUrl?: string;
  nodeEnv?: string;
  clock?: Clock;
  /** Access-token signing keys (NYX_JWT_KEYS). Absent: a random key for this process (dev and tests only). */
  keyring?: Keyring;
  /** Signs the short-lived authorize and login cookies (NYX_COOKIE_KEY). Absent: random for this process. */
  cookieKey?: Buffer;
  relayCallback?: string;
  edgeKey?: string;
  allowedEmails?: string[];
  oidc?: Deps['oidc'];
  google?: Deps['google'];
  /** Meaning search (NYX_SEMANTIC). Absent: nyx_search is plain full-text search only. */
  semantic?: SemanticConfig | null;
  /** Importing a folder or zip: where files are staged (NYX_IMPORT_DIR; default a folder under the system temp dir) and the limits. Tests lower the limits. */
  imports?: ImportsConfig;
  /** How long a request may take to send its body (default 60 s; not for uploads, which have their own timers). Tests shorten it. */
  requestBodyMs?: number;
  /** One structured line per request: method, path without its query, status, milliseconds. Nothing else. Default: none. */
  log?: (line: Record<string, unknown>) => void;
}

const send = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

class BodyError extends Error {
  status: 400 | 413;
  constructor(status: 400 | 413, message: string) { super(message); this.status = status; }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > 1_000_000) throw new BodyError(413, 'body too large');
    chunks.push(ch as Buffer);
  }
  if (!chunks.length) return undefined;
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new BodyError(400, 'body is not valid JSON'); }
}

export function createNyxServer(opts: ServerOptions): http.Server & { imports: ImportService } {
  const nodeEnv = opts.nodeEnv ?? process.env.NODE_ENV;
  if (opts.dev?.enabled && nodeEnv === 'production') throw new Error('NYX_DEV must not be on when NODE_ENV=production');
  const publicUrl = opts.publicUrl ?? 'http://127.0.0.1:43940';
  const origin = new URL(publicUrl).origin;
  // NYX_RELAY_CALLBACK: one relay callback, or several separated by commas (one per relay that may connect Talos).
  const relayCallbacks = (opts.relayCallback ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (opts.relayCallback?.trim() && !relayCallbacks.length) throw new Error('NYX_RELAY_CALLBACK has no address in it (only commas or spaces)');
  for (const cb of relayCallbacks) {
    let u: URL | null = null;
    try { u = new URL(cb); } catch { /* refused below */ }
    if (!u || u.protocol !== 'https:' || u.username || u.password || /[?#]/.test(cb) || u.href !== cb)
      throw new Error('NYX_RELAY_CALLBACK must list exact HTTPS URLs without credentials, query or fragment, separated by commas');
  }
  const live = liveFeatures(opts.relayCallback, relayCallbacks);
  const cookie = cookieConfig(publicUrl);
  const secure = cookie.secure;
  // The dev routes exist only with NYX_DEV=1, never in production, and only for a loopback peer: otherwise they are absent (404).
  const devOpen = (req: http.IncomingMessage) => !!opts.dev?.enabled && nodeEnv !== 'production' && isLoopbackPeer(req.socket.remoteAddress);
  const notFound404 = (res: http.ServerResponse) => send(res, 404, { error: 'not found' });
  const clock = opts.clock ?? systemClock;

  const d: Deps = {
    pool: opts.pool, clock, publicUrl, origin, issuer: origin, resource: `${origin}/mcp`,
    session: cookie,
    authz: { name: secure ? '__Host-nyx-authz' : 'nyx_dev_authz', secure },
    login: { name: secure ? '__Host-nyx-login' : 'nyx_dev_login', secure },
    cookieKey: opts.cookieKey ?? randomBytes(32),
    keyring: opts.keyring ?? Keyring.random(),
    devVerifier: opts.dev?.enabled && nodeEnv !== 'production' ? opts.dev.auth : null,
    relayCallbacks, edgeKey: opts.edgeKey,
    allowedEmails: new Set((opts.allowedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
    google: opts.oidc ? undefined : opts.google, oidc: opts.oidc,
  };
  const imports = new ImportService(opts.pool, opts.imports);
  const accounts = createAccounts(d);
  if (opts.oidc && opts.dev?.enabled) throw new Error('Org mode requires dev auth to be off');
  const google = createGoogle(d);

  // Stateless: a fresh MCP server per request, bound to the person the bearer token names. The first successful call stamps the connection.
  const mcpHandler = async (req: http.IncomingMessage & { auth?: AuthInfo }, res: http.ServerResponse) => {
    try {
      const userId = String(req.auth?.extra?.userId ?? '');
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only (stateless server)' }, { allow: 'POST' });
      const body = await readJson(req);
      const mcp = buildMcpServer(opts.pool, userId, () => ({ nowMs: clock.now(), publicUrl: origin, resource: d.resource }), opts.semantic, imports, !req.auth?.scopes.includes('nyx'));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      void withUser(opts.pool, null, (c) => c.query('select nyx.connection_seen($1)', [userId])).catch(() => {});
    } catch (e) {
      if (e instanceof BodyError) {
        if (!res.headersSent) send(res, e.status, { error: e.message }, e.status === 413 ? { connection: 'close' } : {});
        return;
      }
      if (!res.headersSent) send(res, 500, { error: 'server error' });
      else res.end();
      console.error(JSON.stringify({ at: new Date().toISOString(), svc: 'core', msg: 'request failed', code: errClass(e) }));
    }
  };
  // /hook/chart is bearer-only; the chart itself is a later slice, so a good token meets "not built yet".
  const hookHandler = (_req: http.IncomingMessage, res: http.ServerResponse) => send(res, 501, { error: { code: 'not_implemented', message: 'The chart is not built yet.' } }, { 'cache-control': 'no-store' });
  const oauth = createOAuthApp(d, mcpHandler as never, hookHandler as never);

  // One-time upload addresses: a client that gets this many wrong in a minute is slowed down. Right ones are not counted.
  const uploadFails = new KeyedWindows(10, 60_000, clock);
  const importUpload = async (req: http.IncomingMessage, res: http.ServerResponse, path: string) => {
    // Every early answer hangs up instead of reading what is still coming (up to 200 MB the edge lets through for this path).
    const refuse = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      if (!req.complete) res.once('finish', () => req.socket.destroy());
      return sendJson(res, status, body, { 'cache-control': 'no-store', connection: 'close', ...headers });
    };
    if (req.method !== 'POST') return refuse(405, { error: { code: 'method_not_allowed', message: 'POST only.' } }, { allow: 'POST' });
    const peer = normAddr(clientIp(d, req) ?? req.socket.remoteAddress ?? 'unknown');
    const full = uploadFails.full(peer);
    if (full.full) return refuse(429, { error: { code: 'too_many', message: 'Too many tries. Wait a moment.' } }, { 'retry-after': String(full.retryAfter) });
    try {
      const run = await imports.uploadWithToken(path.slice('/upload/import/'.length), req);
      if (!run) { // one answer for every way a token can be wrong, used or late
        uploadFails.hit(peer);
        return refuse(403, { error: { code: 'bad_token', message: 'This upload address is not valid, was already used, or has expired. Ask Claude for a new one.' } });
      }
      return sendJson(res, 201, { import_id: run.id }, { 'cache-control': 'no-store' });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (!req.complete) { e.headers.connection = 'close'; res.once('finish', () => req.socket.destroy()); }
      return sendError(res, e, { 'cache-control': 'no-store' });
    }
  };

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    // The one-time token is part of the path: it is never logged.
    const logged = (u: string) => (u.startsWith('/upload/import/') ? '/upload/import/-' : u.split('?')[0].slice(0, 200));
    if (opts.log) res.on('finish', () => opts.log!({ at: new Date().toISOString(), svc: 'core', method: req.method, path: logged(req.url ?? '/'), status: res.statusCode, ms: Date.now() - t0 }));
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname;
      if (isOAuthPath(path)) return oauth.handler(req, res);
      if (path === '/healthz' || path === '/healthz/live') {
        try {
          // The 2 s covers the whole check, including waiting for a free connection.
          const check = withUser(opts.pool, null, (c) => c.query('select 1'), 2000);
          check.catch(() => {});
          let timer: NodeJS.Timeout | undefined;
          try { await Promise.race([check, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 2000); })]); } finally { clearTimeout(timer); }
          // upload_max: this core's import upload limit (what the edge must let through); routes_hash: the edge path table it expects (src/edge.ts).
          // features: what live Nyx depends on, self-tested (src/live-features.ts). /healthz/live is the core's healthcheck: 503 if one is missing.
          if (path === '/healthz/live') return sendJson(res, live.ok ? 200 : 503, live.ok ? { ok: true, db: 'up', features: live.features } : { ok: false, db: 'up', missing: live.missing });
          return sendJson(res, 200, { ok: true, db: 'up', upload_max: imports.limits.maxBytes, routes_hash: EDGE_ROUTES_HASH, features: live.features });
        } catch { return sendJson(res, 503, { ok: false, db: 'down' }); }
      }
      if (path.startsWith('/upload/import/')) return await importUpload(req, res, path);
      if (path.startsWith('/api/') || path === '/api') return await handleApi({ pool: opts.pool, origin, cookie, org: d.oidc?.org, allowedEmails: [...d.allowedEmails], clock, resource: d.resource, imports }, req, res, url);

      if (path === '/oauth/consent') return await handleConsent(d, req, res, url);
      if (d.oidc && path.startsWith('/auth/') && path !== '/auth/sign-out') {
        if (path === '/auth/oidc') return await google.start(req, res, url);
        if (path === '/auth/oidc/callback') return await google.callback(req, res, url);
        return notFound404(res);
      }
      if (path === '/auth/password') return await accounts.passwordPost(req, res);
      if (path === '/auth/set-password') return await accounts.setPasswordPost(req, res);
      if (path === '/auth/check-link') return await accounts.checkLinkPost(req, res);
      if (path === '/auth/google') return await google.start(req, res, url);
      if (path === '/auth/google/callback') return await google.callback(req, res, url);

      if (path === '/auth/sign-out') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'POST only.' } }, { allow: 'POST' });
        if (req.headers.origin !== origin) {
          res.writeHead(403, { 'content-type': 'application/json' });
          return void res.end(JSON.stringify({ error: { code: 'bad_origin', message: 'That request did not come from this site.' } }));
        }
        await readBody(req, 4096).catch(() => {});
        const sid = parseCookies(req.headers.cookie).get(cookie.name);
        if (sid) await endSession(opts.pool, sid);
        return sendJson(res, 200, { signed_out: true, drop_local_data: true }, { 'set-cookie': clearCookie(cookie), 'clear-site-data': '"cache", "storage"', 'cache-control': 'private, no-store' });
      }

      // The dev routes live in their own file, loaded only when the dev gate is open. The production image does not contain that file.
      if (devOpen(req)) {
        const dev = await import('./dev-routes.ts');
        if (await dev.handleDev({ pool: opts.pool, cookie, auth: opts.dev!.auth }, req, res, url)) return;
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof BodyError) {
        if (!res.headersSent) send(res, e.status, { error: e.message }, e.status === 413 ? { connection: 'close' } : {});
        return;
      }
      if (!res.headersSent) send(res, 500, { error: 'server error' });
      else res.end();
      console.error(JSON.stringify({ at: new Date().toISOString(), svc: 'core', msg: 'request failed', code: errClass(e) }));
    }
  });
  // A finite backstop above the longest upload (the 30-minute total limit). Every request that is still sending its body after a minute is dropped,
  // whether or not an answer has gone out already; one answered before its body arrived is hung up on rather than read to the end. An upload's body
  // is bounded by its own timers (idle, total) while it is being received.
  server.requestTimeout = 35 * 60_000;
  const bodyMs = opts.requestBodyMs ?? 60_000;
  server.on('request', (req, res) => {
    let path = '';
    try { path = new URL(req.url ?? '/', 'http://x').pathname; } catch { /* the handler answers it */ }
    const upload = path === '/api/imports' || /^\/upload\/import\/[A-Za-z0-9_.-]{20,200}$/.test(path);
    // The guard: a body still arriving after bodyMs ends the connection. It starts with the request (not for an upload, which has its own timers while
    // it is received) and starts again if an answer goes out before the body has arrived; then the rest of the body is read and thrown away
    // (so the connection can serve the next request, as it does on any server), and only a body that does not finish in time is cut off.
    let t: NodeJS.Timeout | undefined;
    const sock = req.socket; // kept here: req.socket is null once the connection has closed
    const clear = () => { clearTimeout(t); sock.off('close', clear); };
    const arm = () => { clearTimeout(t); t = setTimeout(() => { if (!req.complete) sock.destroy(); }, bodyMs); t.unref(); };
    if (!upload) arm();
    sock.once('close', clear); req.once('end', clear);
    res.once('finish', () => { if (!req.complete) { req.resume(); arm(); } });
    res.once('close', () => { if (req.complete) clear(); }); // a request that was fully received needs no guard once it is answered
  });
  return Object.assign(server, { imports });
}

/** What a log line may say about an error: its code or class, never its message (a database message can quote a value). */
const errClass = (e: unknown) => String((e as { code?: string }).code ?? (e as Error)?.name ?? 'error');

// `node src/server.ts` starts the real thing.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const dbUrl = process.env.NYX_DATABASE_URL;
  if (!dbUrl) { console.error('NYX_DATABASE_URL (the nyx_app login) is required'); process.exit(1); }
  const dev = process.env.NYX_DEV === '1';
  if (!process.env.NYX_PUBLIC_URL && !dev) { console.error('NYX_PUBLIC_URL (the one public address, like https://nyx.example.com) is required unless NYX_DEV=1'); process.exit(1); }
  if (process.env.NODE_ENV === 'production' && !/^https:\/\//.test(process.env.NYX_PUBLIC_URL ?? '')) { console.error('NYX_PUBLIC_URL must be an https address when NODE_ENV=production'); process.exit(1); }
  const pool = makePool(dbUrl);
  const auth = dev && process.env.NODE_ENV !== 'production' ? new (await import('./auth.ts')).DevTokenAuth() : undefined;
  if (dev && process.env.NODE_ENV === 'production') { console.error('NYX_DEV=1 is refused when NODE_ENV=production'); process.exit(1); }
  const prod = process.env.NODE_ENV === 'production';
  if (prod && (!process.env.NYX_JWT_KEYS || !process.env.NYX_COOKIE_KEY || !process.env.NYX_EDGE_KEY)) { console.error('NYX_JWT_KEYS, NYX_COOKIE_KEY and NYX_EDGE_KEY are required when NODE_ENV=production'); process.exit(1); }
  if (prod && (Buffer.from(process.env.NYX_COOKIE_KEY!, 'base64url').length < 32 || process.env.NYX_EDGE_KEY!.length < 32)) { console.error('NYX_COOKIE_KEY must be at least 32 bytes (base64url) and NYX_EDGE_KEY at least 32 characters'); process.exit(1); }
  const org = process.env.NYX_ORG_ID;
  const issuer = process.env.NYX_OIDC_ISSUER;
  const clientId = process.env.NYX_OIDC_CLIENT_ID, clientSecret = process.env.NYX_OIDC_CLIENT_SECRET;
  if ((org || issuer || clientId || clientSecret) && !(org && issuer && clientId && clientSecret && !dev &&
      new URL(issuer).protocol === 'https:' && !/[?#]/.test(issuer))) throw new Error('Incomplete or invalid org OIDC configuration');
  const oidc = org && issuer && clientId && clientSecret ? { org, issuer, clientId, clientSecret } : undefined;
  const gid = process.env.NYX_GOOGLE_CLIENT_ID, gsecret = process.env.NYX_GOOGLE_CLIENT_SECRET;
  // Google sign-in works only for people on the allow-list. An empty list in production would sign out every Google-only person at the first sweep.
  if (!oidc && prod && gid && gsecret && !(process.env.NYX_ALLOWED_EMAILS ?? '').split(',').some((e) => e.trim())) {
    console.error('NYX_ALLOWED_EMAILS must not be empty when Google sign-in is configured and NODE_ENV=production (every Google-only person would be signed out)');
    process.exit(1);
  }
  // Meaning search: off unless NYX_SEMANTIC=1. On, it needs the two private model services (embed and rerank) and a database that has the embeddings table.
  let semantic: SemanticConfig | null = null;
  let stopEmbed: (() => void) | null = null;
  if (process.env.NYX_SEMANTIC === '1') {
    const eurl = process.env.NYX_EMBED_URL, rurl = process.env.NYX_RERANK_URL, mkey = process.env.NYX_MODEL_KEY ?? '';
    if (!eurl || !rurl || Buffer.byteLength(mkey) < 32) { console.error('NYX_SEMANTIC=1 needs NYX_EMBED_URL, NYX_RERANK_URL and NYX_MODEL_KEY (at least 32 bytes)'); process.exit(1); }
    if (!MODEL_KEY_RE.test(mkey)) { console.error('NYX_MODEL_KEY may only hold letters, digits and . _ ~ + / = - (for example: openssl rand -hex 32)'); process.exit(1); }
    const have = await pool.query("select to_regclass('nyx.page_embeddings') is not null as t");
    if (!have.rows[0].t) { console.error('NYX_SEMANTIC=1 but the database has no meaning-search table: run the migrate step against a Postgres that has pgvector'); process.exit(1); }
    const api = teiModelApi({ embedUrl: eurl, rerankUrl: rurl, key: mkey, embedModel: process.env.NYX_EMBED_MODEL || undefined, rerankModel: process.env.NYX_RERANK_MODEL || undefined });
    // Anything but a plain number from 0 (exclusive) to 2 stops the start: a typo would give NaN, and every distance passes a NaN limit.
    const rawMax = process.env.NYX_SEMANTIC_MAX_DISTANCE;
    const maxDistance = rawMax === undefined || rawMax === '' ? undefined : Number(rawMax);
    if (maxDistance !== undefined && !(Number.isFinite(maxDistance) && maxDistance > 0 && maxDistance <= 2)) { console.error('NYX_SEMANTIC_MAX_DISTANCE must be a number above 0 and at most 2 (a cosine distance; 0.55 is the default)'); process.exit(1); }
    const rawBudget = process.env.NYX_RERANK_BUDGET_MS;
    const rerankBudgetMs = rawBudget === undefined || rawBudget === '' ? undefined : Number(rawBudget);
    if (rerankBudgetMs !== undefined && !(Number.isInteger(rerankBudgetMs) && rerankBudgetMs >= 50 && rerankBudgetMs <= 2000)) { console.error('NYX_RERANK_BUDGET_MS must be a whole number of milliseconds from 50 to 2000 (1200 is the default)'); process.exit(1); }
    const rawTop = process.env.NYX_RERANK_TOP_K;
    const rerankTopK = rawTop === undefined || rawTop === '' ? undefined : Number(rawTop);
    if (rerankTopK !== undefined && !(Number.isInteger(rerankTopK) && rerankTopK >= 2 && rerankTopK <= 25)) { console.error('NYX_RERANK_TOP_K must be a whole number from 2 to 25 (10 is the default)'); process.exit(1); }
    const jsonLog = (m: string) => console.log(JSON.stringify({ at: new Date().toISOString(), svc: 'core', msg: m }));
    semantic = { api, maxDistance, rerankBudgetMs, rerankTopK, log: jsonLog };
    stopEmbed = startEmbedJob(pool, api, { log: jsonLog });
  }
  await (await import('./org-roster.ts')).checkDeployment(pool,org);
  const swept = oidc ? { sessions: 0, families: 0 } : await sweepAllowlist(pool, (process.env.NYX_ALLOWED_EMAILS ?? '').split(','));
  console.log(`allow-list sweep: ${swept.sessions} session(s) and ${swept.families} connection(s) ended`);
  const server = createNyxServer({
    pool, oidc, dev: auth ? { auth, enabled: true } : undefined, publicUrl: process.env.NYX_PUBLIC_URL, nodeEnv: process.env.NODE_ENV,
    keyring: process.env.NYX_JWT_KEYS ? Keyring.parse(process.env.NYX_JWT_KEYS) : undefined,
    cookieKey: process.env.NYX_COOKIE_KEY ? Buffer.from(process.env.NYX_COOKIE_KEY, 'base64url') : undefined,
    relayCallback: process.env.NYX_RELAY_CALLBACK || undefined,
    edgeKey: process.env.NYX_EDGE_KEY, semantic,
    log: (line) => console.log(JSON.stringify(line)),
    allowedEmails: (process.env.NYX_ALLOWED_EMAILS ?? '').split(','),
    // The discovery override is for the local OIDC stub; production always asks Google.
    google: gid && gsecret ? { clientId: gid, clientSecret: gsecret, discoveryUrl: (!prod && process.env.NYX_GOOGLE_DISCOVERY_URL) || 'https://accounts.google.com/.well-known/openid-configuration' } : undefined,
  });
  startPurgeTimer(pool);
  startExpireTimer(pool);
  const port = Number(process.env.NYX_PORT ?? 3939);
  const host = process.env.NYX_HOST ?? '127.0.0.1'; // the image sets NYX_HOST=0.0.0.0; a bare run listens on loopback only
  const importTimers = server.imports.start();
  server.listen(port, host, () => console.log(`nyx listening on :${port}${dev ? ' (dev token issuer ON)' : ''}`));
  const stop = () => { stopEmbed?.(); importTimers.stop(); server.closeIdleConnections(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
