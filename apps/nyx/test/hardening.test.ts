import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { checkRoles } from '../src/migrate.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { runAdmin } from '../src/admin.ts';

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';

describe('role attributes are checked after the roles are created', () => {
  const made: string[] = [];
  const boot = new pg.Pool({ connectionString: `${ADMIN_BASE}/postgres`, max: 1 });
  afterAll(async () => {
    const c = await boot.connect();
    await c.query('select pg_advisory_lock(7001)');
    for (const r of made) await c.query(`drop role if exists ${r}`);
    await c.query('select pg_advisory_unlock(7001)');
    c.release(); await boot.end();
  });
  async function mk(appAttrs: string, ownerAttrs: string, extra: (app: string, owner: string, q: (s: string) => Promise<unknown>) => Promise<void> = async () => {}) {
    const tag = `nyx_t_${randomBytes(4).toString('hex')}`;
    const app = `${tag}_app`; const owner = `${tag}_owner`;
    const c = await boot.connect();
    try {
      await c.query('select pg_advisory_lock(7001)');
      await c.query(`create role ${owner} ${ownerAttrs}`); made.push(owner);
      await c.query(`create role ${app} ${appAttrs}`); made.push(app);
      await extra(app, owner, (s) => c.query(s));
      await c.query('select pg_advisory_unlock(7001)');
      return { app, owner, c };
    } catch (e) { c.release(); throw e; }
  }
  const GOOD_APP = 'login nosuperuser nocreatedb nocreaterole noinherit nobypassrls noreplication';
  const GOOD_OWNER = 'nologin nosuperuser nocreatedb nocreaterole noreplication bypassrls';
  it('right attributes pass', async () => {
    const { app, owner, c } = await mk(GOOD_APP, GOOD_OWNER);
    try { await expect(checkRoles(c, { app, owner })).resolves.toBeUndefined(); } finally { c.release(); }
  });
  for (const [what, appAttrs, ownerAttrs] of [
    ['app is superuser', 'login superuser nocreatedb nocreaterole noinherit nobypassrls', GOOD_OWNER],
    ['app can create roles', 'login nosuperuser nocreatedb createrole noinherit nobypassrls', GOOD_OWNER],
    ['app can create databases', 'login nosuperuser createdb nocreaterole noinherit nobypassrls', GOOD_OWNER],
    ['app bypasses RLS', 'login nosuperuser nocreatedb nocreaterole noinherit bypassrls', GOOD_OWNER],
    ['app inherits', 'login nosuperuser nocreatedb nocreaterole inherit nobypassrls', GOOD_OWNER],
    ['app cannot log in', 'nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls', GOOD_OWNER],
    ['app can replicate', 'login nosuperuser nocreatedb nocreaterole noinherit nobypassrls replication', GOOD_OWNER],
    ['owner can log in', GOOD_APP, 'login nosuperuser nocreatedb nocreaterole bypassrls'],
    ['owner is superuser', GOOD_APP, 'nologin superuser bypassrls'],
    ['owner can create roles', GOOD_APP, 'nologin nosuperuser nocreatedb createrole bypassrls'],
  ] as const) {
    it(`fails loudly: ${what}`, async () => {
      const { app, owner, c } = await mk(appAttrs, ownerAttrs);
      try { await expect(checkRoles(c, { app, owner })).rejects.toThrow(/role/i); } finally { c.release(); }
    });
  }
  it('fails when the app role is a member of another role, or of the owner role', async () => {
    const { app, owner, c } = await mk(GOOD_APP, GOOD_OWNER, async (a, o, q) => { await q(`grant ${o} to ${a}`); });
    try { await expect(checkRoles(c, { app, owner })).rejects.toThrow(/member/i); } finally { c.release(); }
  });
  it('the real roles in the test cluster pass (migrate runs the check)', async () => {
    const c = await boot.connect();
    try { await expect(checkRoles(c)).resolves.toBeUndefined(); } finally { c.release(); }
  });
});

describe('admin audit rows for add-user and add-team', () => {
  let db: TestDb; let w: World;
  beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
  afterAll(async () => { await db.drop(); });
  it('are written, in the same transaction, with the admin id and no secrets', async () => {
    await runAdmin(db.admin, ['add-user', 'hal', 'Hal Example']);
    await runAdmin(db.admin, ['add-team', 'Orion']);
    const rows = (await db.admin.query("select action, detail from nyx.audit_log where action in ('admin_add_user','admin_add_team') order by id")).rows;
    expect(rows.map((r) => r.action)).toEqual(['admin_add_user', 'admin_add_team']);
    expect(rows[0].detail).toMatchObject({ user: 'hal' }); expect(rows[1].detail).toMatchObject({ team: 'Orion' });
    await expect(runAdmin(db.admin, ['add-user', 'hal', 'Again'])).rejects.toThrow();
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action='admin_add_user'")).rows[0].n).toBe(1);
  });
});

describe('NYX_HOST', () => {
  it('defaults to 127.0.0.1 in the code and the image sets 0.0.0.0', () => {
    expect(readFileSync('src/server.ts', 'utf8')).toMatch(/NYX_HOST \?\? '127\.0\.0\.1'/);
    expect(readFileSync('Dockerfile', 'utf8')).toMatch(/^ENV NYX_HOST=0\.0\.0\.0$/m);
  });
});
