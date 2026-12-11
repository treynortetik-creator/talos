import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { resetAndSeed } from '../scripts/e2e-seed.ts';
import { migrate } from '../src/migrate.ts';
import { APP_PASSWORD } from './helpers.ts';

// Database and role DDL share catalogs: same lock as migrate() and the other tests.
async function ddl(c: pg.Client, sql: string) { await c.query('select pg_advisory_lock(7001)'); try { await c.query(sql); } finally { await c.query('select pg_advisory_unlock(7001)'); } }

async function otherDatabases(): Promise<string[]> {
  const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect();
  try {
    return (await c.query("select datname from pg_database where not datistemplate and datname <> 'postgres' and datname <> 'nyx_e2e' and datname not like 'nyx\\_t\\_%' and datname not like 'nyx\\_test%'")).rows.map((r) => r.datname as string);
  } finally { await c.end(); }
}

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const name = `nyx_t_${randomBytes(5).toString('hex')}`;
afterAll(async () => {
  const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect();
  await c.query('select pg_advisory_lock(7001)'); await c.query(`drop database if exists ${name} with (force)`); await c.query('select pg_advisory_unlock(7001)'); await c.end();
});

describe('npm run e2e:seed', () => {
  it('resets and seeds a separate database: ana, ben, cleo, Atlas, linked pages; running twice gives the same world', { timeout: 120_000 }, async () => {
    // The shared test server holds other databases (the compose one, other tests' databases): name them as accepted for this run only.
    const others = await otherDatabases();
    for (let i = 0; i < 2; i++) {
      const r = await resetAndSeed({ adminBase: ADMIN_BASE, dbName: name, appPassword: APP_PASSWORD, acceptDatabases: others });
      expect(r.passwordReset).toBe(false); // nyx_app already existed here: its password is left alone
    }
    const db = new pg.Client({ connectionString: `${ADMIN_BASE}/${name}` }); await db.connect();
    try {
      const q = async (s: string) => (await db.query(s)).rows;
      expect((await q('select handle from nyx.users order by handle')).map((r) => r.handle)).toEqual(['ana', 'ben', 'cleo']);
      expect(await q(`select u.handle, m.curator, t.name from nyx.team_members m join nyx.users u on u.id=m.user_id join nyx.teams t on t.id=m.team_id order by t.name, u.handle`))
        .toEqual([{ handle: 'ana', curator: true, name: 'Atlas' }, { handle: 'ben', curator: false, name: 'Atlas' }, { handle: 'ana', curator: true, name: 'company' }]);
      expect((await q("select count(*)::int n from nyx.pages where status='current'"))[0].n).toBeGreaterThanOrEqual(8);
      expect((await q("select count(*)::int n from nyx.pages where cardinality(link_targets) > 0"))[0].n).toBeGreaterThanOrEqual(3);
      expect((await q("select count(*)::int n from nyx.pages where place='mine'"))[0].n).toBeGreaterThanOrEqual(2);
      expect((await q('select count(*)::int n from nyx.sessions'))[0].n).toBe(0);
    } finally { await db.end(); }
  });
  it('refuses to touch any database that is not named nyx_e2e or nyx_t_*', async () => {
    await expect(resetAndSeed({ adminBase: ADMIN_BASE, dbName: 'nyx_load', appPassword: APP_PASSWORD })).rejects.toThrow(/refus/i);
    await expect(resetAndSeed({ adminBase: ADMIN_BASE, dbName: 'nyx', appPassword: APP_PASSWORD })).rejects.toThrow(/refus/i);
  });

  it('refuses a URL that carries a path or a query (the reviewer bypass), before it connects to anything', { timeout: 120_000 }, async () => {
    const victim = `nyx_v_${randomBytes(4).toString('hex')}`;
    const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect();
    await ddl(c, `create database ${victim}`);
    try {
      for (const base of [`${ADMIN_BASE}/${victim}?application_name=`, `${ADMIN_BASE}/${victim}`, `${ADMIN_BASE}?sslmode=disable`, `${ADMIN_BASE}/x?application_name=`])
        await expect(resetAndSeed({ adminBase: base, dbName: name, appPassword: APP_PASSWORD, acceptDatabases: await otherDatabases() }), base).rejects.toThrow(/refus/i);
      const v = new pg.Client({ connectionString: `${ADMIN_BASE}/${victim}` }); await v.connect();
      try { expect((await v.query("select count(*)::int n from information_schema.schemata where schema_name = 'nyx'")).rows[0].n).toBe(0); } finally { await v.end(); }
    } finally { await ddl(c, `drop database if exists ${victim} with (force)`); await c.end(); }
  });

  it('refuses when the server holds a database that is not nyx_e2e, postgres, a template or a test one, and lists it', { timeout: 120_000 }, async () => {
    const other = `real_${randomBytes(4).toString('hex')}`;
    const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect();
    await ddl(c, `create database ${other}`);
    try {
      const err = await resetAndSeed({ adminBase: ADMIN_BASE, dbName: name, appPassword: APP_PASSWORD }).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/refus/i);
      expect(err?.message).toContain(other);
      // and nothing was reset: the test database from the first test is still there with its data
      const d = new pg.Client({ connectionString: `${ADMIN_BASE}/${name}` }); await d.connect();
      try { expect((await d.query('select count(*)::int n from nyx.users')).rows[0].n).toBe(3); } finally { await d.end(); }
    } finally { await ddl(c, `drop database if exists ${other} with (force)`); await c.end(); }
  });

  it('only nyx_e2e and nyx_t_* are ever reset: a nyx_test* name is refused as a target', async () => {
    for (const n of ['nyx_test_prod', 'nyx_test', 'nyx_e2e2', 'nyx_t_']) await expect(resetAndSeed({ adminBase: ADMIN_BASE, dbName: n, appPassword: APP_PASSWORD, acceptDatabases: await otherDatabases() }), n).rejects.toThrow(/refus/i);
  });

  it('migrate leaves the nyx_app password alone when told to', async () => {
    const pool = new pg.Pool({ connectionString: `${ADMIN_BASE}/${name}`, max: 1 });
    try {
      // nyx_app is one role for the whole server, and every test file's migrate sets its password again (a fresh salt, so a new
      // verifier each time): comparing the stored hash raced the files running beside this one. The other password must not log in.
      await migrate(pool, 'some-other-password', { setAppPassword: false });
      const u = new URL(`${ADMIN_BASE}/${name}`); u.username = 'nyx_app'; u.password = 'some-other-password';
      const app = new pg.Client({ connectionString: u.toString() });
      await expect(app.connect()).rejects.toThrow(/password authentication failed/);
      await app.end().catch(() => {});
    } finally { await pool.end(); }
  });
});
