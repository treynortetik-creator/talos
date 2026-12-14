// An idle pooled connection that the server ends (a restart, pg_terminate_backend, DROP DATABASE ... WITH (FORCE)) makes the pool emit
// 'error'. A pool with no listener turns that into an uncaught exception: it crashes the app, and it failed a whole test run once with
// every test green. Each pool the app or the tests own must hold a listener, and must serve the next query on a new connection.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { makePool } from '../src/db.ts';
import { createTestDb, type TestDb } from './helpers.ts';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); });
afterAll(async () => { await db.drop(); });

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  if (!ok()) throw new Error(`timed out waiting for ${what}`);
};

/** Make one connection idle in the pool, then have the server end every connection of that role in the test database. */
async function killIdle(pool: pg.Pool, role: string): Promise<void> {
  const c = await pool.connect();
  c.release();
  expect(pool.idleCount).toBe(1);
  const r = await db.admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and usename = $2 and pid <> pg_backend_pid()', [db.name, role]);
  expect(r.rowCount).toBeGreaterThan(0);
  await until('the pool to drop the dead connection', () => pool.totalCount === 0);
}

describe('an idle connection ended by the server', () => {
  it('the test database app pool survives it and serves the next query on a new connection', async () => {
    expect(db.app.listenerCount('error')).toBeGreaterThan(0);
    await killIdle(db.app, 'nyx_app');
    expect((await db.app.query('select 1 as n')).rows[0].n).toBe(1);
  });

  it('the test database admin pool survives it too', async () => {
    expect(db.admin.listenerCount('error')).toBeGreaterThan(0);
    const victim = await db.admin.connect();
    const killer = await db.admin.connect();
    const pid = (await victim.query('select pg_backend_pid() p')).rows[0].p as number;
    victim.release();
    const total = db.admin.totalCount;
    await killer.query('select pg_terminate_backend($1)', [pid]);
    killer.release();
    await until('the pool to drop the dead connection', () => db.admin.totalCount < total);
    expect((await db.admin.query('select 2 as n')).rows[0].n).toBe(2);
  });

  it('the app pool (makePool) survives it and serves the next query on a new connection', async () => {
    const pool = makePool(db.appUrl, 2);
    try {
      expect(pool.listenerCount('error')).toBeGreaterThan(0);
      await killIdle(pool, 'nyx_app');
      expect((await pool.query('select 1 as n')).rows[0].n).toBe(1);
    } finally { await pool.end(); }
  });
});
