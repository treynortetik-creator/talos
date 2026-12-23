import { createHash } from 'node:crypto';
import http from 'node:http';
import type pg from 'pg';
import { withUser } from './db.ts';
import { ApiError, readJsonObject, sendError, sendJson, parseCookies, notFound, type CookieConfig } from './http.ts';
import { checkPage, Conflict, createPage, deletePage, getPage, restorePage, placePages, putPage } from './pages-api.ts';
import { getSettings, me, putSettings, start } from './home.ts';
import { systemClock, type Clock } from './clock.ts';
import { setupStatus } from './setup.ts';
import { getBrief, listBriefs } from './briefs-api.ts';
import { getPlace, patchItem } from './items-places-api.ts';
import { bringBack, getVersion, listVersions } from './history.ts';
import { ProposalConflict, answerProposal, createProposal, decideProposal, getProposal, handOn, listProposals, loadProposal, resubmitProposal, withdrawProposal } from './proposals-api.ts';
import { GRAPH_TIMEOUT_MS, getGraph } from './graph-api.ts';
import { search } from './rest-search.ts';
import { sessionUser } from './session.ts';
import { loadCtx, type Ctx } from './shape.ts';
import { echoRefused, type ImportService } from './imports.ts';

export interface ApiDeps { pool: pg.Pool; origin: string; cookie: CookieConfig; allowedEmails?: string[]; org?: string; clock?: Clock; resource?: string; imports?: ImportService }

interface Req { env: { nowMs: number; publicUrl: string; resource: string }; params: string[]; query: URLSearchParams; body: Record<string, unknown>; ifNoneMatch: string | undefined }
interface Out { status?: number; body?: unknown; headers?: Record<string, string> }
interface Route { method: string; re: RegExp; write: boolean; noBody?: boolean; singleFlight?: boolean; timeoutMs?: number; run: (ctx: Ctx, r: Req) => Promise<Out>; direct?: (userId: string, r: DirectReq) => Promise<Out> }
/** Routes that manage their own transactions (imports: an upload takes minutes, a commit writes in batches) get the person and the raw request. */
interface DirectReq { imports: ImportService; params: string[]; query: URLSearchParams; body: Record<string, unknown>; req: http.IncomingMessage; res: http.ServerResponse }
const direct = (method: string, re: RegExp, write: boolean, f: (userId: string, r: DirectReq) => Promise<Out>, noBody = false): Route =>
  ({ method, re, write, noBody, run: async () => { throw notFound(); }, direct: f });

const ok = (body: unknown): Out => ({ body });
const ROUTES: Route[] = [
  { method: 'GET', re: /^\/api\/me$/, write: false, run: async (ctx) => ok(await me(ctx)) },
  { method: 'GET', re: /^\/api\/start$/, write: false, run: async (ctx, r) => {
    const body = await start(ctx);
    // A strong ETag over the answer without its clock, so an unchanged home screen is a 304.
    const { generated_at: _g, ...rest } = body;
    const etag = `"${createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 32)}"`;
    const headers = { etag, 'cache-control': 'private, no-cache', vary: 'Cookie' };
    if (r.ifNoneMatch && r.ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) return { status: 304, headers };
    return { body, headers };
  } },
  // Read only. Set-up is written from the person's own MCP connection (nyx_setup), never from here: no other method has a route (405).
  { method: 'GET', re: /^\/api\/setup-status$/, write: false, run: async (ctx, r) => {
    const body = await setupStatus(ctx, r.env);
    const etag = `"${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32)}"`;
    const headers = { etag, 'cache-control': 'private, no-store', vary: 'Cookie' };
    if (r.ifNoneMatch && r.ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) return { status: 304, headers };
    return { body, headers };
  } },
  { method: 'GET', re: /^\/api\/settings$/, write: false, run: async (ctx) => ok(await getSettings(ctx)) },
  { method: 'PUT', re: /^\/api\/settings$/, write: true, run: async (ctx, r) => ok(await putSettings(ctx, r.body)) },
  { method: 'POST', re: /^\/api\/pages$/, write: true, run: async (ctx, r) => ({ status: 201, body: await createPage(ctx, r.body) }) },
  { method: 'GET', re: /^\/api\/pages\/([^/]+)$/, write: false, run: async (ctx, r) => ok(await getPage(ctx, r.params[0])) },
  { method: 'PUT', re: /^\/api\/pages\/([^/]+)$/, write: true, run: async (ctx, r) => ok(await putPage(ctx, r.params[0], r.body)) },
  { method: 'DELETE', re: /^\/api\/pages\/([^/]+)$/, write: true, noBody: true, run: async (ctx, r) => ok(await deletePage(ctx, r.params[0], r.query)) },
  { method: 'POST', re: /^\/api\/pages\/([^/]+)\/restore$/, write: true, noBody: true, run: async (ctx, r) => ok(await restorePage(ctx, r.params[0])) },
  { method: 'POST', re: /^\/api\/pages\/([^/]+)\/checked$/, write: true, run: async (ctx, r) => ok(await checkPage(ctx, r.params[0], r.body)) },
  { method: 'GET', re: /^\/api\/pages\/([^/]+)\/versions$/, write: false, run: async (ctx, r) => ok(await listVersions(ctx, r.params[0], r.query)) },
  { method: 'GET', re: /^\/api\/pages\/([^/]+)\/versions\/([^/]+)$/, write: false, run: async (ctx, r) => ok(await getVersion(ctx, r.params[0], r.params[1], r.query)) },
  { method: 'POST', re: /^\/api\/pages\/([^/]+)\/versions\/([^/]+)\/bring-back$/, write: true, run: async (ctx, r) => ok(await bringBack(ctx, r.params[0], r.params[1], r.body)) },
  { method: 'GET', re: /^\/api\/proposals$/, write: false, run: async (ctx, r) => ok(await listProposals(ctx, r.query)) },
  { method: 'POST', re: /^\/api\/proposals$/, write: true, run: async (ctx, r) => ({ status: 201, body: await createProposal(ctx, r.body) }) },
  { method: 'GET', re: /^\/api\/proposals\/([^/]+)$/, write: false, run: async (ctx, r) => ok(await getProposal(ctx, r.params[0])) },
  { method: 'POST', re: /^\/api\/proposals\/([^/]+)\/decide$/, write: true, run: async (ctx, r) => ok(await decideProposal(ctx, r.params[0], r.body)) },
  { method: 'POST', re: /^\/api\/proposals\/([^/]+)\/answer$/, write: true, run: async (ctx, r) => ok(await answerProposal(ctx, r.params[0], r.body)) },
  { method: 'POST', re: /^\/api\/proposals\/([^/]+)\/resubmit$/, write: true, run: async (ctx, r) => ({ status: 201, body: await resubmitProposal(ctx, r.params[0], r.body) }) },
  { method: 'PUT', re: /^\/api\/proposals\/([^/]+)\/reviewer$/, write: true, run: async (ctx, r) => ok(await handOn(ctx, r.params[0], r.body)) },
  { method: 'POST', re: /^\/api\/proposals\/([^/]+)\/withdraw$/, write: true, run: async (ctx, r) => ok(await withdrawProposal(ctx, r.params[0], r.body)) },
  { method: 'GET', re: /^\/api\/search$/, write: false, run: async (ctx, r) => ok(await search(ctx, r.query)) },
  { method: 'GET', re: /^\/api\/graph$/, write: false, singleFlight: true, timeoutMs: GRAPH_TIMEOUT_MS, run: async (ctx, r) => ok(await getGraph(ctx, r.query)) },
  { method: 'GET', re: /^\/api\/briefs$/, write: false, run: async (ctx, r) => ok(await listBriefs(ctx, r.query)) },
  { method: 'GET', re: /^\/api\/briefs\/([^/]+)$/, write: false, run: async (ctx, r) => ok(await getBrief(ctx, r.params[0])) },
  { method: 'PATCH', re: /^\/api\/items\/([^/]+)$/, write: true, run: async (ctx, r) => ok(await patchItem(ctx, r.params[0], r.body)) },
  { method: 'GET', re: /^\/api\/places\/([^/]+)$/, write: false, run: async (ctx, r) => ok(await getPlace(ctx, r.params[0])) },
  // Importing a folder or a zip (upload, preview, commit). One person's imports are invisible to everyone else (404).
  direct('POST', /^\/api\/imports$/, true, async (u, r) => {
    try { return { status: 201, body: { import: await r.imports.upload(u, r.req) } }; } catch (e) {
      // The body may still be arriving: answer, then hang up rather than read the rest.
      if (e instanceof ApiError && !r.req.complete) { e.headers.connection = 'close'; r.res.once('finish', () => r.req.socket.destroy()); }
      throw e;
    }
  }, true),
  direct('GET', /^\/api\/imports$/, false, async (u, r) => ({ body: await r.imports.list(u, r.query) })),
  direct('GET', /^\/api\/imports\/places$/, false, async (u, r) => ({ body: await r.imports.places(u) })),
  direct('GET', /^\/api\/imports\/([^/]+)$/, false, async (u, r) => ({ body: { import: await r.imports.get(u, r.params[0]) } })),
  direct('GET', /^\/api\/imports\/([^/]+)\/items$/, false, async (u, r) => ({ body: await r.imports.items(u, r.params[0], r.query) })),
  // Take refused notes in, with their secrets removed (only while the run is previewed). All or nothing, unless partial: true (as nyx_import_release).
  direct('POST', /^\/api\/imports\/([^/]+)\/release$/, true, async (u, r) => {
    if (r.body.partial !== undefined && typeof r.body.partial !== 'boolean') {
      throw new ApiError(422, 'validation_failed', 'Some fields need fixing.', { fields: [{ field: 'partial', code: 'bad_format', message: 'partial must be true or false.' }] });
    }
    const x = await r.imports.release(u, r.params[0], r.body.paths, { partial: r.body.partial === true });
    const e = echoRefused(x.refused);
    return { body: { import: x.run, released: x.released, refused: e.refused, refused_more: e.more } };
  }),
  direct('POST', /^\/api\/imports\/([^/]+)\/commit$/, true, async (u, r) => ({ body: { import: await r.imports.commit(u, r.params[0]) } })),
  // Take a committed import back within 24 hours (pages it added are archived, pages it changed get their earlier text; pages edited since are kept).
  direct('POST', /^\/api\/imports\/([^/]+)\/undo$/, true, async (u, r) => ({ body: await r.imports.undo(u, r.params[0]) })),
  direct('DELETE', /^\/api\/imports\/([^/]+)$/, true, async (u, r) => ({ body: { import: await r.imports.cancel(u, r.params[0]) } }), true),
  { method: 'GET', re: /^\/api\/places\/([^/]+)\/pages$/, write: false, run: async (ctx, r) => ok(await placePages(ctx, r.params[0], r.query)) },
];

const inFlight = new Set<string>();
const unauthenticated = () => new ApiError(401, 'unauthenticated', 'Sign in to continue.', { sign_in_url: '/sign-in' });

function dbDown(e: unknown) {
  const code = (e as { code?: string }).code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === '57P01' || code === '08006' || code === '08001' || /timeout|terminat/i.test((e as Error).message ?? '');
}

export async function handleApi(deps: ApiDeps, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const base = { 'cache-control': 'private, no-store' };
  const method = req.method ?? 'GET';
  try {
    const path = url.pathname;
    const matches = ROUTES.map((r) => ({ r, m: r.re.exec(path) })).filter((x) => x.m);
    if (!matches.length) throw notFound();
    const hit = matches.find((x) => x.r.method === method);
    if (!hit) throw new ApiError(405, 'method_not_allowed', 'Method not allowed.', {}, { allow: matches.map((x) => x.r.method).join(', ') });
    const route = hit.r; const params = hit.m!.slice(1);

    // /api takes the session cookie only. A bearer is refused outright.
    if (req.headers.authorization !== undefined) throw unauthenticated();
    const cookieVal = parseCookies(req.headers.cookie).get(deps.cookie.name);
    const userId = cookieVal ? await sessionUser(deps.pool, cookieVal, deps.allowedEmails, deps.org) : null;
    if (!userId) throw unauthenticated();

    if (route.write && req.headers.origin !== deps.origin) throw new ApiError(403, 'bad_origin', 'That request did not come from this site.');
    const body = route.write && !route.noBody ? await readJsonObject(req) : {};
    if (route.direct) {
      if (!deps.imports) throw notFound();
      const o = await route.direct(userId, { imports: deps.imports, params, query: url.searchParams, body, req, res });
      sendJson(res, o.status ?? 200, o.body, o.headers ?? base);
      return;
    }

    // Only a test server has its own clock: it sets the instant proposals expire by (production leaves nyx.now() = now()).
    const run = async <T>(fn: (ctx: Ctx) => Promise<T>) => withUser(deps.pool, userId, async (c) => {
      if (deps.clock && deps.clock !== systemClock) await c.query("select set_config('nyx.now', $1, true)", [new Date(deps.clock.now()).toISOString()]);
      // Every version a write makes says it came from the web app (a suggestion's approval and a bring back are told by the database itself).
      if (route.write) await c.query("select set_config('nyx.v_via', 'web', true)");
      return fn(await loadCtx(c, userId));
    }, route.timeoutMs);
    let out: Out;
    // A route that is costly for the database lets one call per person run at a time; another gets 429 at once, before it takes a connection.
    if (route.singleFlight) {
      if (inFlight.has(`${route.re.source}:${userId}`)) throw new ApiError(429, 'busy', 'Wait for your last request to finish.', {}, { 'retry-after': '2' });
      inFlight.add(`${route.re.source}:${userId}`);
    }
    try {
      out = await run((ctx) => route.run(ctx, { env: { nowMs: (deps.clock ?? systemClock).now(), publicUrl: deps.origin, resource: deps.resource ?? `${deps.origin}/mcp` }, params, query: url.searchParams, body, ifNoneMatch: req.headers['if-none-match'] }));
    } catch (e) {
      if (e instanceof ProposalConflict) {
        const proposal = await run((ctx) => loadProposal(ctx, e.id));
        if (!proposal) throw notFound();
        throw e.code === 'already_decided'
          ? new ApiError(409, 'already_decided', e.words ?? 'That proposal is no longer open.', { proposal })
          : e.code === 'proposer_left'
            ? new ApiError(409, 'proposer_left', 'The person who suggested this can no longer see this place.', { proposal })
            : new ApiError(409, 'proposal_changed', 'The proposer changed this proposal since you read it.', { proposal });
      }
      if (!(e instanceof Conflict)) throw e;
      // The transaction is gone; read the page as it is now to answer with it.
      const current = await run(async (ctx) => (await getPage(ctx, e.pageId).catch((x) => { if (x instanceof ApiError && x.status === 404) return null; throw x; })));
      if (!current) throw e.gone ?? notFound();
      throw new ApiError(409, 'version_conflict', 'Someone else changed this page.', { current_version: current.version, current });
    } finally {
      if (route.singleFlight) inFlight.delete(`${route.re.source}:${userId}`);
    }
    if (out.status === 304) { res.writeHead(304, { ...out.headers }); res.end(); return; }
    sendJson(res, out.status ?? 200, out.body, { ...(out.headers ? out.headers : base) });
  } catch (e) {
    if (e instanceof ApiError) return sendError(res, e, base);
    const err = e as { code?: string; message?: string };
    console.error('api request failed:', err.code ?? '', err.message ?? '');
    if (err.code === '57014') return sendError(res, new ApiError(500, 'server_error', 'That took too long.'), base);
    if (dbDown(e)) return sendError(res, new ApiError(503, 'unavailable', 'Nyx cannot reach its database right now.'), base);
    if (err.code === '22P02') return sendError(res, notFound(), base);
    return sendError(res, new ApiError(500, 'server_error', 'Something went wrong.'), base);
  }
}
