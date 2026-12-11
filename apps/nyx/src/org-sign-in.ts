import type pg from 'pg';
import { withUser } from './db.ts';
import { newSessionId, sessionHash } from './session.ts';

// Lifecycle writes hold the exclusive form of this lock until their entire transaction commits.
export async function lockOrgAccess(c: pg.PoolClient) {
  await c.query('select pg_advisory_xact_lock_shared(73901)');
}

export async function orgSignIn(pool: pg.Pool, org: string, issuer: string, subject: string, old?: string) {
  return withUser(pool, null, async (c) => {
    await lockOrgAccess(c);
    const uid = (await c.query('select nyx_org.resolve($1,$2,$3) as uid', [org, issuer, subject])).rows[0].uid;
    if (!uid) return null;
    const sid = newSessionId();
    if (!(await c.query('select nyx.session_create($1,$2) as ok', [uid, sessionHash(sid)])).rows[0].ok) return null;
    if (old) await c.query('select nyx.session_delete($1)', [sessionHash(old)]);
    return sid;
  });
}
