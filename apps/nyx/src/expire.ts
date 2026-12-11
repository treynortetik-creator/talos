import type pg from 'pg';
import { withUser } from './db.ts';

/** Writes "expired" on every proposal past its expires_at. Reads already treat those as expired, so this only tidies up. */
export async function expireProposals(pool: pg.Pool): Promise<number> {
  return withUser(pool, null, async (c) => (await c.query('select nyx.expire_proposals() as n')).rows[0].n as number);
}

/** Runs the sweep now and then every 5 minutes. The timer never keeps the process alive; a failed run is logged and tried again. */
export function startExpireTimer(pool: pg.Pool, everyMs = 5 * 60_000): { stop(): void; ran: Promise<void> } {
  const run = async () => {
    try { const n = await expireProposals(pool); if (n) console.log(`expiry: ${n} proposal(s) expired`); } catch (e) { console.error('expiry sweep failed:', (e as Error).message); }
  };
  const ran = run();
  const t = setInterval(() => { void run(); }, everyMs);
  t.unref();
  return { stop: () => clearInterval(t), ran };
}
