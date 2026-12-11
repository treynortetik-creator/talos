import type pg from 'pg';
import { PURGE_DAYS } from './purge.ts';
import { noting } from './version-note.ts';

export type RestoreResult = 'restored' | 'not_found' | 'not_deleted';

/**
 * Brings a deleted Mine page back exactly as it was (no new text): clears deleted_at and the archive, which makes a new version, and logs 'restore'.
 * Owner only, and only within 30 days by the database clock. The row is locked first, with the same lock the purge takes, so a restore and a
 * purge of the same page never both act: whoever locks second sees the other's result (a purged page is simply not found).
 * not_found: no such page, someone else's, a brief, already purged, or past the 30 days. not_deleted: it is not a deleted page.
 */
export async function restoreDeleted(c: pg.PoolClient, userId: string, id: string): Promise<RestoreResult> {
  const r = (await c.query(
    `select p.deleted_at, (p.deleted_at >= now() - ($3::int * interval '1 day')) as within
       from nyx.pages p where p.id = $1 and p.place = 'mine' and p.owner_user = $2 and p.page_type = 'page' for update of p`, [id, userId, PURGE_DAYS])).rows[0];
  if (!r) return 'not_found';
  if (!r.deleted_at) return 'not_deleted';
  if (!r.within) return 'not_found'; // past 30 days but not yet purged: the same answer as gone, so timing tells nothing
  await noting(c, { kind: 'restore' }, () => c.query("update nyx.pages set status = 'current', deleted_at = null where id = $1", [id]));
  await c.query("insert into nyx.audit_log (user_id, action, place, page_id, detail) values ($1, 'restore', 'mine', $2, '{}')", [userId, id]);
  return 'restored';
}
