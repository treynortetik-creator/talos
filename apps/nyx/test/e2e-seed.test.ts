import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { resetAndSeed } from '../scripts/e2e-seed.ts';
import { APP_PASSWORD } from './helpers.ts';

// Database and role DDL share catalogs: same lock as migrate() and the other tests.
async function ddl(c: pg.Client, sql: string) { await c.query('select pg_advisory_lock(7001)'); try { await c.query(sql); } finally { await c.query('select pg_advisory_unlock(7001)'); } }

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const name = `nyx_t_${randomBytes(5).toString('hex')}`;

describe('npm run e2e:seed', () => {
  it('refuses to touch any database that is not named nyx_e2e or nyx_t_*', async () => {
    await expect(resetAndSeed({ adminBase: ADMIN_BASE, dbName: 'nyx_load', appPassword: APP_PASSWORD })).rejects.toThrow(/refus/i);
    await expect(resetAndSeed({ adminBase: ADMIN_BASE, dbName: 'nyx', appPassword: APP_PASSWORD })).rejects.toThrow(/refus/i);
  });

  it('refuses when the server holds a database that is not nyx_e2e, postgres, a template or a test one, and lists it', { timeout: 120_000 }, async () => {
    const other = `real_${randomBytes(4).toString('hex')}`;
    const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect();
    await ddl(c, `create database ${other}`);
    try {
      const err = await resetAndSeed({ adminBase: ADMIN_BASE, dbName: name, appPassword: APP_PASSWORD }).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/refus/i);
      expect(err?.message).toContain(other);
      expect((await c.query('select 1 from pg_database where datname = $1', [name])).rowCount).toBe(0); // and nothing was made
    } finally { await ddl(c, `drop database if exists ${other} with (force)`); await c.end(); }
  });
});
