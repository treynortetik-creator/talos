import http from 'node:http';
import { timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { readJsonObject, sendJson, ApiError } from './http.ts';
import { applyRoster, Conflict, lockOrg, rosterMember } from './org-roster.ts';
import { withUser } from './db.ts';
import { sha256 } from './deps.ts';
import { endUserSessions } from './admin.ts';

export const scope = z.enum(['sync', 'suspend', 'end-sessions', 'export', 'audit', 'usage']);
export const serviceClients = z
  .array(
    z.strictObject({
      id: z.string().min(1),
      hash: z.string().regex(/^[0-9a-f]{64}$/),
      scopes: z.array(scope).min(1),
    })
  )
  .min(1);
interface Config {
  org: string;
  issuer: string;
  ownerKey: KeyObject;
  clients: z.infer<typeof serviceClients>;
}
const command = z.strictObject({ membership: z.uuid(), request_id: z.uuid() });
const approval = command.extend({ expires: z.number().int(), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
class Forbidden extends Error {}

async function perform(
  c: pg.PoolClient,
  cfg: Config,
  actor: string,
  operation: 'export' | 'end-sessions',
  body: unknown
) {
  const { membership, request_id } = (operation === 'export' ? approval : command).parse(body);
  let receipt: Record<string, unknown> | null = null;
  if (operation === 'export') {
    const { expires, signature } = approval.parse(body);
    const now = Math.floor(Date.now() / 1000);
    const message = JSON.stringify(['head-museum-export', cfg.org, membership, request_id, expires]);
    if (
      expires <= now ||
      expires > now + 300 ||
      !verify(null, Buffer.from(message), cfg.ownerKey, Buffer.from(signature, 'base64url'))
    )
      throw new Forbidden();
    receipt = {
      expires,
      signature,
      destination: 'Head Museum',
      owner_key_fingerprint: sha256(cfg.ownerKey.export({ type: 'spki', format: 'der' })).toString('hex'),
    };
  }
  const row = (await c.query('select user_id,status from nyx_org.members where membership=$1', [membership])).rows[0];
  if (!row || (operation === 'export' && row.status !== 'departed')) throw new Conflict('Membership unavailable');
  const prev = (await c.query('select * from nyx_org.events where request_id=$1', [request_id])).rows[0];
  if (prev) {
    if (
      operation === 'end-sessions' &&
      prev.operation === operation &&
      prev.membership === membership &&
      prev.actor === actor
    )
      return { confirmed: true };
    throw new Conflict('Consumed request');
  }
  await c.query('insert into nyx_org.events(operation,membership,request_id,actor,approval) values($1,$2,$3,$4,$5)', [
    operation,
    membership,
    request_id,
    actor,
    receipt,
  ]);
  if (operation === 'end-sessions') {
    await endUserSessions(c, row.user_id);
    return { confirmed: true };
  }
  const pages = await c.query(
    "select to_jsonb(p)-'tsv' as page from nyx.pages p where owner_user=$1 and place='mine' order by id",
    [row.user_id]
  );
  const versions = await c.query(
    `select v.page_id,v.version,v.snapshot,v.at from nyx.page_versions v join nyx.pages p on p.id=v.page_id
    where p.owner_user=$1 and p.place='mine' and v.place='mine' and v.owner_user=$1 order by v.page_id,v.version`,
    [row.user_id]
  );
  const items = await c.query('select * from nyx.open_items where owner_user=$1 order by id', [row.user_id]);
  return {
    items: items.rows,
    destination: 'Head Museum',
    membership,
    request_id,
    pages: pages.rows.map((r) => r.page),
    versions: versions.rows,
  };
}

export function createOrgAdmin(pool: pg.Pool, cfg: Config) {
  const clients = serviceClients.parse(cfg.clients);
  if (!cfg.org || !cfg.issuer || cfg.ownerKey.type !== 'public' || cfg.ownerKey.asymmetricKeyType !== 'ed25519')
    throw new Error('Invalid org admin configuration');
  return http.createServer(async (req, res) => {
    const reply = (code: number, data: unknown) => sendJson(res, code, data, { 'cache-control': 'no-store' });
    try {
      const url = new URL(req.url ?? '/', 'http://internal');
      const route = /^\/internal\/org\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      const op = scope.safeParse(route?.[2]);
      if (!route || !op.success) return reply(404, { error: 'not_found' });
      const bearer = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? '');
      const client = bearer && clients.find((x) => timingSafeEqual(Buffer.from(x.hash, 'hex'), sha256(bearer[1])));
      if (!client) return reply(401, { error: 'unauthorized' });
      const operation = op.data;
      if (route[1] !== cfg.org || !client.scopes.includes(operation)) throw new Forbidden();
      const report = operation === 'audit' || operation === 'usage';
      if (req.method !== (report ? 'GET' : 'POST')) return reply(405, { error: 'method_not_allowed' });
      if (report) {
        const after = url.searchParams.get('after');
        const data = await withUser(pool, null, async (c) => {
          await lockOrg(c, cfg.org);
          if (operation === 'audit') {
            const cursor = z
              .string()
              .regex(/^\d{1,18}$/)
              .parse(after ?? '0');
            const feed = z.enum(['org', 'activity']).parse(url.searchParams.get('feed') ?? 'org');
            if (feed === 'activity')
              return (
                await c.query(
                  `select a.id,a.at,m.membership,a.action,a.place
              from nyx.audit_log a join nyx_org.members m on m.user_id=a.user_id
              where a.id>$1 order by a.id limit 250`,
                  [cursor]
                )
              ).rows;
            return (await c.query('select * from nyx_org.events where id>$1 order by id limit 250', [cursor])).rows;
          }
          if (after) z.uuid().parse(after);
          return (
            await c.query(
              `select m.membership,m.revision,m.status,m.synced_at,
            (select count(*)::int from nyx.audit_log a where a.user_id=m.user_id) as actions,
            (select count(*)::int from nyx.runs r where r.user_id=m.user_id) as runs,
            (m.status <> 'active' and (not u.disabled or exists(select from nyx.sessions s where s.user_id=u.id)
              or exists(select from nyx.oauth_families f where f.user_id=u.id and f.revoked_at is null))) as pending_revocation
            from nyx_org.members m join nyx.users u on u.id=m.user_id
            where ($1::uuid is null or m.membership>$1) order by m.membership limit 250`,
              [after]
            )
          ).rows;
        });
        return reply(200, { as_of: new Date().toISOString(), rows: data });
      }
      const body = await readJsonObject(req);
      if (operation === 'sync' || operation === 'suspend') {
        const m = rosterMember.parse(body);
        if (m.issuer !== cfg.issuer) throw new Forbidden();
        const uid = await applyRoster(pool, cfg.org, m, client.id, operation === 'suspend');
        return reply(200, { user_id: uid, revision: m.revision });
      }
      const result = await withUser(pool, null, async (c) => {
        await lockOrg(c, cfg.org);
        return perform(c, cfg, client.id, operation, body);
      });
      return reply(200, result);
    } catch (err) {
      if (err instanceof Forbidden) return reply(403, { error: 'forbidden' });
      if (err instanceof z.ZodError) return reply(400, { error: 'invalid_input' });
      if (err instanceof ApiError) return reply(err.status, { error: err.code });
      if (err instanceof Conflict || (err as { code?: string }).code === '23505')
        return reply(409, { error: 'conflict' });
      return reply(503, { error: 'unavailable' });
    }
  });
}
