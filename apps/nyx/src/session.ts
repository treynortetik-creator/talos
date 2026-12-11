import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { withUser } from './db.ts';

/** The id the browser holds: 32 random bytes. Only its sha256 reaches the database. */
export const newSessionId = (): string => randomBytes(32).toString('base64url');
export const sessionHash = (id: string): Buffer | null => hashOf(id);
const hashOf = (id: string): Buffer | null => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return null;
  const raw = Buffer.from(id, 'base64url');
  return raw.length === 32 ? createHash('sha256').update(raw).digest() : null;
};

/** Starts a session for an enabled person. Returns the cookie value, or null (unknown or disabled). */
export async function startSession(pool: pg.Pool, userId: string): Promise<string | null> {
  const id = newSessionId();
  const ok = await withUser(pool, null, async (c) => (await c.query('select nyx.session_create($1, $2) as ok', [userId, hashOf(id)])).rows[0].ok as boolean);
  return ok ? id : null;
}
/** Every way of signing in (dev now, password and Google later) goes through here: a new id, and the presented old session (if any) ends. */
export async function signIn(pool: pg.Pool, userId: string, presentedId?: string): Promise<string | null> {
  const id = await startSession(pool, userId);
  if (id && presentedId) await endSession(pool, presentedId);
  return id;
}
/** The person behind a cookie value (and stamps last_used), or null. */
export async function sessionUser(pool: pg.Pool, id: string, allowedEmails?: string[], org?: string): Promise<string | null> {
  const h = hashOf(id);
  if (!h) return null;
  const u = await withUser(pool, null, async (c) => (await c.query('select nyx.session_lookup($1) as u', [h])).rows[0].u as string | null);
  // A Google-only person whose address left the allow-list is treated as signed out, and the session ends.
  if (u && org) return (await pool.query('select nyx_org.active_member($1,$2) as ok', [org,u])).rows[0].ok ? u : null;
  if (u && allowedEmails && !(await withUser(pool, null, async (c) => (await c.query('select nyx.person_ok($1,$2) as ok', [u, allowedEmails])).rows[0].ok as boolean))) {
    await endSession(pool, id);
    return null;
  }
  return u;
}
export async function endSession(pool: pg.Pool, id: string): Promise<void> {
  const h = hashOf(id);
  if (h) await withUser(pool, null, (c) => c.query('select nyx.session_delete($1)', [h]));
}
