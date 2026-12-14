import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { Request, Response } from 'express';
import type pg from 'pg';
import { withUser } from './db.ts';
import type { Deps } from './deps.ts';
import { ApiError, sendError } from './http.ts';
import { getPage } from './pages-api.ts';
import { search } from './rest-search.ts';
import { loadCtx } from './shape.ts';

type PageRef = { id: string; title: string; place: {kind: string; name: string} };
function reference(page: PageRef, origin: string) {
  return { id: page.id, title: page.title, scope: page.place.kind,
    team_name: page.place.kind === 'team' ? page.place.name : null, citation: origin + '/page/' + page.id };
}

/** A pages:read token works only while its grant is live: a revoked or signed-out one is refused here, before its JWT runs out. /read and /mcp both ask. */
export async function requireActiveGrant(c: pg.PoolClient, d: Deps, auth: AuthInfo): Promise<void> {
  const active = await c.query('select 1 from nyx.active_read_grants where grant_key=$1 and client_id=$2 and resource=$3',
    [auth.extra?.grant ?? null, auth.clientId, d.resource]);
  // A grant also works only while its client still returns to a listed relay (one relay per client, enforced at /register): taking a relay off NYX_RELAY_CALLBACK cuts its grants off at once (and verifyAccessToken cuts every other scope its clients hold: clientCutOff in oauth.ts).
  const client = await c.query('select redirect_uris from nyx.oauth_client_get($1)', [auth.clientId]);
  const listed = (client.rows[0]?.redirect_uris as string[] | undefined)?.some((u) => d.relayCallbacks.includes(u));
  if (!active.rowCount || !listed) throw new ApiError(401, 'invalid_token', 'Inactive grant.', {}, { 'www-authenticate': 'Bearer error="invalid_token"' });
}

export async function hostedRead(d: Deps, req: Request, res: Response) {
  const auth = req.auth!;
  const user = auth.extra!.userId as string;
  const query = new URL(req.originalUrl, d.origin).searchParams;
  try {
    const result = await withUser(d.pool, user, async c => {
      await requireActiveGrant(c, d, auth);
      const ctx = await loadCtx(c, user);
      if (req.path === '/read/open') {
        const page = await getPage(ctx, query.get('id') ?? '');
        return { ...reference(page, d.origin), body: page.body, source: page.source, version: page.version };
      }
      const { items, next_cursor } = await search(ctx, query);
      return { items: items.map(page => ({ ...reference(page, d.origin), snippet: page.snippet.text })), next_cursor };
    });
    res.json(result);
  } catch (error) {
    if (error instanceof ApiError) return sendError(res, error);
    throw error;
  }
}
