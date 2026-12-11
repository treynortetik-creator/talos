import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { checkForceRls, checkRoles, ensureVector, migrate, preflight } from '../src/migrate.ts';
import { APP_PASSWORD, createTestDb } from './helpers.ts';

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const extra: Array<() => Promise<void>> = [];
afterAll(async () => { for (const f of extra.reverse()) await f(); });

async function scratchDb() {
  const name = `nyx_t_${randomBytes(6).toString('hex')}`;
  const boot = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` });
  await boot.connect(); await boot.query(`create database ${name}`); await boot.end();
  const pool = new pg.Pool({ connectionString: `${ADMIN_BASE}/${name}`, max: 2 });
  extra.push(async () => {
    await pool.end();
    const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` });
    await c.connect(); await c.query('select pg_advisory_lock(7001)'); await c.query(`drop database if exists ${name} with (force)`); await c.query('select pg_advisory_unlock(7001)'); await c.end();
  });
  return { name, pool };
}
const has = async (pool: pg.Pool, reg: string) => (await pool.query('select to_regclass($1) is not null as t', [reg])).rows[0].t as boolean;

describe('migration 013 and pgvector', () => {
  it('vector absent (or switched off): 013 is skipped cleanly and NOT recorded, nothing else changes, meaning search stays off', async () => {
    const { pool } = await scratchDb();
    const applied = await migrate(pool, APP_PASSWORD, { vector: 'off' });
    expect(applied).toContain('012_oauth_accounts.sql');
    expect(applied.some((f) => f.startsWith('013_') || f.startsWith('018_'))).toBe(false);
    expect(await has(pool, 'nyx.page_embeddings')).toBe(false);
    expect((await pool.query("select count(*)::int as n from public.nyx_migrations where name like '013_%'")).rows[0].n).toBe(0);
  });
  it('then vector available: the next run applies 013 (and a third run has nothing to do)', async () => {
    const { pool } = await scratchDb();
    await migrate(pool, APP_PASSWORD, { vector: 'off' });
    const again = await migrate(pool, APP_PASSWORD, { vector: 'auto' });
    expect(again).toEqual(['013_page_embeddings_needs_vector.sql', '018_page_embeddings_768_needs_vector.sql']);
    expect(await has(pool, 'nyx.page_embeddings')).toBe(true);
    expect(await migrate(pool, APP_PASSWORD)).toEqual([]);
  });
  it('018: a database that already has 013 and old 3-number vectors loses them and then holds 768-number vectors only', async () => {
    const { pool } = await scratchDb();
    await migrate(pool, APP_PASSWORD);
    // Put the table back into its 013 shape with an old row, and forget that 018 ran.
    await pool.query('alter table nyx.page_embeddings drop constraint page_embeddings_dim_matches');
    await pool.query('alter table nyx.page_embeddings alter column embedding type public.vector');
    await pool.query('alter table nyx.page_embeddings add constraint page_embeddings_dim_matches check (public.vector_dims(embedding) = dim)');
    const owner = (await pool.query("insert into nyx.users (handle, display_name) values ('zed', 'Zed') returning id")).rows[0].id;
    const page = (await pool.query("insert into nyx.pages (place, owner_user, title, body) values ('mine', $1, 't', 'b') returning id", [owner])).rows[0].id;
    await pool.query("insert into nyx.page_embeddings (page_id, page_version, model, dim, embedding) values ($1, 1, 'old', 3, '[1,2,3]')", [page]);
    await pool.query("delete from public.nyx_migrations where name like '018_%'");
    expect(await migrate(pool, APP_PASSWORD)).toEqual(['018_page_embeddings_768_needs_vector.sql']);
    expect((await pool.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n).toBe(0);
    await expect(pool.query("insert into nyx.page_embeddings (page_id, page_version, model, dim, embedding) values ($1, 1, 'old', 3, '[1,2,3]')", [page])).rejects.toThrow(/768/);
    await pool.query("insert into nyx.page_embeddings (page_id, page_version, model, dim, embedding) values ($1, 1, 'm', 768, array_fill(0.5::real, array[768])::public.vector)", [page]);
    expect(await migrate(pool, APP_PASSWORD)).toEqual([]);
  });
  it('vector present: a fresh database gets the extension and the table in one run', async () => {
    const { pool } = await scratchDb();
    const applied = await migrate(pool, APP_PASSWORD);
    expect(applied).toContain('013_page_embeddings_needs_vector.sql');
    expect((await pool.query("select extname from pg_extension where extname = 'vector'")).rows.length).toBe(1);
  });
  it('ensureVector: not offered by the server -> false (skip); offered but refused -> a message that says what to do; installed -> true', async () => {
    const q = (answers: Record<string, any[] | Error>) => ({ query: async (sql: string) => {
      const key = Object.keys(answers).find((k) => sql.includes(k))!;
      const a = answers[key]; if (a instanceof Error) throw a; return { rows: a };
    } });
    expect(await ensureVector(q({ 'from pg_extension': [], 'from pg_available_extensions': [] }))).toBe(false);
    expect(await ensureVector(q({ 'from pg_extension': [{}] }))).toBe(true);
    await expect(ensureVector(q({ 'from pg_extension': [], 'from pg_available_extensions': [{}], 'create extension': new Error('permission denied to create extension "vector"') })))
      .rejects.toThrow(/offered by this database server but creating it was refused.*NYX_VECTOR=off/);
  });
});

describe('migrate stops with a clear message when the database refuses', () => {
  async function lowRole(attrs: string) {
    const role = `nyx_t_low_${randomBytes(4).toString('hex')}`;
    await new pg.Pool({ connectionString: `${ADMIN_BASE}/postgres`, max: 1 }).query(`create role ${role} login password 'low' ${attrs}`);
    extra.push(async () => {
      const p = new pg.Pool({ connectionString: `${ADMIN_BASE}/postgres`, max: 1 });
      await p.query(`drop owned by ${role}`).catch(() => {}); await p.query(`drop role if exists ${role}`).catch(() => {}); await p.end();
    });
    return role;
  }
  const asRole = async (role: string, attrsDb = true) => {
    const { name } = await scratchDb();
    const a = new pg.Pool({ connectionString: `${ADMIN_BASE}/${name}`, max: 1 });
    if (attrsDb) { await a.query(`grant all on database ${name} to ${role}`); await a.query(`grant create on schema public to ${role}`); }
    await a.end();
    const u = new URL(`${ADMIN_BASE}/${name}`); u.username = role; u.password = 'low';
    const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    extra.push(async () => { await pool.end(); });
    return pool;
  };
  const NEW = ['nyx_t_no_owner_' + randomBytes(3).toString('hex'), 'nyx_t_no_app_' + randomBytes(3).toString('hex')]; // roles that do not exist: the "fresh cluster" case

  it('a database user that cannot create roles', async () => {
    const pool = await asRole(await lowRole('nocreaterole'));
    const c = await pool.connect();
    await expect(preflight(c, NEW)).rejects.toThrow(/not allowed to: create roles.*Nothing was changed/);
    c.release();
  });
  it('a database user that can create roles but not one with BYPASSRLS (what managed hosts usually allow)', async () => {
    const pool = await asRole(await lowRole('createrole'));
    const c = await pool.connect();
    await expect(preflight(c, NEW)).rejects.toThrow(/BYPASSRLS/);
    // and the failed probe left no role behind
    expect((await c.query("select count(*)::int as n from pg_roles where rolname like 'nyx_preflight_probe%'")).rows[0].n).toBe(0);
    c.release();
  });
  it('a database user that may not create tables in schema public (Postgres 15 default) is told so before anything is created', async () => {
    const pool = await asRole(await lowRole('createrole'), false);
    const c = await pool.connect();
    await expect(preflight(c, NEW)).rejects.toThrow(/create tables in schema public/);
    c.release();
  });
  it('migrate() runs that check first: with a user that cannot create roles, not one migration statement is sent', async () => {
    const seen: string[] = [];
    const client = { release: () => {}, query: async (sql: string) => {
      seen.push(sql);
      if (sql.includes('from pg_roles r where r.rolname = current_user')) return { rows: [{ rolname: 'lowuser', rolsuper: false, rolcreaterole: false, rolcreatedb: false, can_create: true, can_public: true, has_table: false }] };
      if (sql.includes('count(*)::int as n from pg_roles')) return { rows: [{ n: 0 }] };
      if (sql.includes('select name from public.nyx_migrations')) return { rows: [] };
      return { rows: [] };
    } };
    await expect(migrate({ connect: async () => client } as unknown as pg.Pool, 'pw')).rejects.toThrow(/lowuser.*not allowed to: create roles/);
    expect(seen.some((q) => /create role|create schema|create table nyx\./i.test(q))).toBe(false);
  });
  it('FORCE RLS switched off on any table stops the run with its name', async () => {
    const db = await createTestDb();
    try {
      await db.admin.query('alter table nyx.runs no force row level security');
      await expect(migrate(db.admin, APP_PASSWORD)).rejects.toThrow(/not enabled and forced on: runs/);
      await db.admin.query('alter table nyx.runs force row level security');
      await expect(checkForceRls(db.admin)).resolves.toBeUndefined();
    } finally { await db.drop(); }
  });
});

describe('the preflight probe', () => {
  it('uses a different role name each time, so a role that already has the plain name cannot fake a refusal', async () => {
    const names: string[] = [];
    const client = { query: async (sql: string) => {
      const m = /create role (nyx_preflight_probe\S*)/.exec(sql);
      if (m) { names.push(m[1]); throw new Error('permission denied'); }
      if (sql.includes('from pg_roles r where r.rolname = current_user')) return { rows: [{ rolname: 'x', rolsuper: false, rolcreaterole: true, rolcreatedb: false, can_create: true, can_public: true, has_table: true }] };
      if (sql.includes('count(*)::int as n from pg_roles')) return { rows: [{ n: 0 }] };
      return { rows: [] };
    } };
    await expect(preflight(client, ['a', 'b'])).rejects.toThrow(/BYPASSRLS/);
    await expect(preflight(client, ['a', 'b'])).rejects.toThrow(/BYPASSRLS/);
    expect(names.length).toBe(2);
    for (const n of names) expect(n).toMatch(/^nyx_preflight_probe_[0-9a-f]{8}$/);
    expect(names[0]).not.toBe(names[1]);
  });
});

describe('nyx_backup: the read-only login of the nightly dump', () => {
  it('is created by the migrate step with the password from its settings, can read every row, and can do nothing else', async () => {
    const db = await createTestDb();
    try {
      await migrate(db.admin, APP_PASSWORD, { backupPassword: 'backup-db-password-0123' });
      const r = (await db.admin.query("select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin from pg_roles where rolname = 'nyx_backup'")).rows[0];
      expect(r).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: true, rolcanlogin: true });
      expect((await db.admin.query("select roleid::regrole::text as role from pg_auth_members where member = 'nyx_backup'::regrole")).rows).toEqual([{ role: 'pg_read_all_data' }]);
      const u = new URL(`${ADMIN_BASE}/${db.name}`); u.username = 'nyx_backup'; u.password = 'backup-db-password-0123';
      const bk = new pg.Pool({ connectionString: u.toString(), max: 1 });
      try {
        await db.admin.query("insert into nyx.users (handle, display_name) values ('zed', 'Zed')");
        expect(Number((await bk.query('select count(*) as n from nyx.users')).rows[0].n)).toBeGreaterThan(0); // forced RLS does not hide rows from it
        await expect(bk.query("insert into nyx.users (handle, display_name) values ('x', 'X')")).rejects.toThrow(/permission denied/);
        await expect(bk.query('delete from nyx.pages')).rejects.toThrow(/permission denied/);
        await expect(bk.query('create table public.t (x int)')).rejects.toThrow(/permission denied/);
        await expect(bk.query('set role nyx_owner')).rejects.toThrow(/permission denied|must be member/);
        await expect(bk.query('create role evil')).rejects.toThrow(/permission denied/);
      } finally { await bk.end(); }
    } finally { await db.drop(); }
  });
  it('a short password is refused; no password means no such role is touched', async () => {
    const db = await createTestDb();
    try { await expect(migrate(db.admin, APP_PASSWORD, { backupPassword: 'short' })).rejects.toThrow(/at least 16/); } finally { await db.drop(); }
  });
  it('checkRoles stops the run when the backup login is more than it should be (checked on a scratch role: nyx_backup is shared by the whole cluster)', async () => {
    const name = `nyx_t_bk_${randomBytes(4).toString('hex')}`;
    const boot = new pg.Pool({ connectionString: `${ADMIN_BASE}/postgres`, max: 1 });
    extra.push(async () => { await boot.query(`drop role if exists ${name}`).catch(() => {}); await boot.end(); });
    await boot.query(`create role ${name} login bypassrls`);
    await boot.query(`grant pg_read_all_data to ${name}`);
    const check = () => checkRoles(boot as never, { app: 'nyx_app', owner: 'nyx_owner', backup: name });
    await expect(check()).resolves.toBeUndefined();
    await boot.query(`alter role ${name} createdb`);
    await expect(check()).rejects.toThrow(/can create databases/);
    await boot.query(`alter role ${name} nocreatedb nobypassrls`);
    await expect(check()).rejects.toThrow(/does not bypass row-level security/);
    await boot.query(`alter role ${name} bypassrls superuser`);
    await expect(check()).rejects.toThrow(/is a superuser/);
    await boot.query(`alter role ${name} nosuperuser`);
    await boot.query(`grant pg_write_all_data to ${name}`);
    await expect(check()).rejects.toThrow(/role membership .* in pg_write_all_data/);
    await boot.query(`revoke pg_write_all_data from ${name}`);
    await expect(check()).resolves.toBeUndefined();
  });
});
