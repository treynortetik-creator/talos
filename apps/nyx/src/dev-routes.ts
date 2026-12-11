// Local development only: a token issuer and a sign-in that skip real sign-in. server.ts loads this file only when NYX_DEV=1, outside
// production, for a loopback peer. The production image does not contain this file or src/auth.ts, so there is nothing to switch on.
import type http from 'node:http';
import type pg from 'pg';
import type { DevTokenAuth } from './auth.ts';
import { withUser } from './db.ts';
import { type CookieConfig, parseCookies, safeReturnTo, sessionCookie } from './http.ts';
import { signIn } from './session.ts';

const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** True when it answered. */
export async function handleDev(ctx: { pool: pg.Pool; cookie: CookieConfig; auth: DevTokenAuth }, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path === '/auth/dev') {
    if (req.method !== 'GET') { send(res, 404, { error: 'not found' }); return true; }
    const id = await withUser(ctx.pool, null, async (c) => (await c.query('select nyx.resolve_handle($1) as id', [url.searchParams.get('user') ?? ''])).rows[0].id as string | null);
    const sid = id ? await signIn(ctx.pool, id, parseCookies(req.headers.cookie).get(ctx.cookie.name)) : null;
    if (!sid) { send(res, 404, { error: 'not found' }); return true; }
    res.writeHead(302, { location: safeReturnTo(url.searchParams.get('return_to')), 'set-cookie': sessionCookie(ctx.cookie, sid) });
    res.end();
    return true;
  }
  if (path === '/dev/token') {
    const handle = url.searchParams.get('user') ?? '';
    const scope = url.searchParams.get('scope') ?? 'nyx';
    if (scope !== 'nyx' && scope !== 'chart:read') { send(res, 400, { error: 'unknown scope' }); return true; }
    const r = await withUser(ctx.pool, null, (c) => c.query('select nyx.resolve_handle($1) as id', [handle]));
    if (!r.rows[0].id) { send(res, 404, { error: 'unknown user' }); return true; }
    send(res, 200, { token: ctx.auth.issue(r.rows[0].id, 3600, scope), expires_in: 3600, scope });
    return true;
  }
  return false;
}
