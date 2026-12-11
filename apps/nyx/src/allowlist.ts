import type pg from 'pg';
import { withUser } from './db.ts';

/** At start-up: end the sessions and connections of every Google-only person whose address is no longer on the list. Returns counts only. */
export async function sweepAllowlist(pool: pg.Pool, emails: string[]): Promise<{ sessions: number; families: number }> {
  const list = emails.map((e) => e.trim().toLowerCase()).filter(Boolean);
  return withUser(pool, null, async (c) => (await c.query('select * from nyx.allowlist_sweep($1)', [list])).rows[0]);
}
