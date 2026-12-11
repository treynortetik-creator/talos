import pg from 'pg';

// Dates travel as 'YYYY-MM-DD' strings, never as JS Dates (no timezone drift).
pg.types.setTypeParser(1082, (v: string) => v);

export function makePool(url: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 5000 });
  // An idle connection dying (db restart) must not take the process down; the pool replaces it on next use.
  pool.on('error', (e) => console.error('idle db connection error:', e.message));
  return pool;
}

/** Every app transaction is cancelled after this long (set per transaction, so a pooled connection never keeps it or loses it). */
export const STATEMENT_TIMEOUT_MS = 5000;

/** One request = one transaction with nyx.user_id set locally. Policies read it. */
export async function withUser<T>(pool: pg.Pool, userId: string | null, fn: (c: pg.PoolClient) => Promise<T>, timeoutMs = STATEMENT_TIMEOUT_MS): Promise<T> {
  const c = await pool.connect();
  let broken = false; // a failed ROLLBACK leaves the connection in an unknown state: destroy it, never pool it
  try {
    await c.query('begin');
    await c.query("select set_config('statement_timeout', $1, true)", [String(timeoutMs)]);
    if (userId) await c.query("select set_config('nyx.user_id', $1, true)", [userId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => { broken = true; });
    throw e;
  } finally {
    c.release(broken ? true : undefined);
  }
}
