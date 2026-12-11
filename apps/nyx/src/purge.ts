import type pg from 'pg';
import { withUser } from './db.ts';

/** A deleted Mine page can come back for this long; then the nightly job removes it for good. */
export const PURGE_DAYS = 30;
export const DAY_MS = 86_400_000;
export const DAY_TIMER_MS = DAY_MS;

/** Removes the pages deleted more than 30 days ago by the database's clock. Returns how many went. */
export async function purgeDeleted(pool: pg.Pool): Promise<number> {
  return withUser(pool, null, async (c) => (await c.query('select nyx.purge_deleted_due() as n')).rows[0].n as number, 120_000);
}

/** Runs the purge now and then once a day. The timer never keeps the process alive; a failed run is logged and tried again tomorrow. */
export function startPurgeTimer(pool: pg.Pool, everyMs = DAY_TIMER_MS): { stop(): void; ran: Promise<void> } {
  const run = async () => {
    try {
      const n = await purgeDeleted(pool);
      if (n) console.log(`purge: ${n} deleted page(s) removed for good`);
    } catch (e) { console.error('purge failed:', (e as Error).message); }
  };
  const ran = run();
  const t = setInterval(() => { void run(); }, everyMs);
  t.unref();
  return { stop: () => clearInterval(t), ran };
}
