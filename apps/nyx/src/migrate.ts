import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * Applies migrations/NNN_*.sql in order. Run with the admin pool.
 * 000_* and NNN_admin_* run as the admin; everything else runs as nyx_owner (so nyx_owner owns every object).
 * A file named NNN_*_needs_vector.sql needs the pgvector extension: it is skipped (and not recorded) when the extension is not there.
 * With opts.backupPassword it also keeps the read-only login nyx_backup (the nightly dump uses it instead of the admin login).
 * Finally sets the nyx_app password (from the argument, never from a file in the repo).
 * Anything this role is not allowed to do stops the run with a message that says what to ask the database's owner for.
 */
export async function migrate(admin: pg.Pool, appPassword: string, opts: { setAppPassword?: boolean; vector?: 'auto' | 'off'; backupPassword?: string } = {}): Promise<string[]> {
  const c = await admin.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    // The advisory lock is per database (the role catalog is cluster-wide, so 000 tolerates a concurrent creator itself).
    // It serializes migration runs against this database (parallel servers, parallel test runs).
    await preflight(c); // before anything is created: a refusal changes nothing
    await c.query('select pg_advisory_lock(7001)');
    await c.query('create table if not exists public.nyx_migrations (name text primary key, at timestamptz not null default now())');
    const done = new Set((await c.query('select name from public.nyx_migrations')).rows.map((r) => r.name as string));
    const hasVector = opts.vector === 'off' ? false : await ensureVector(c);
    const files = readdirSync(DIR).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      if (/_needs_vector\.sql$/.test(f) && !hasVector) { skipped.push(f); continue; }
      await c.query('begin');
      try {
        if (!/^(000_|\d{3}_admin_)/.test(f)) {
          await c.query('set local role nyx_owner');
          await c.query('set local search_path = nyx, pg_catalog');
        }
        await c.query(readFileSync(join(DIR, f), 'utf8'));
        await c.query('reset role');
        await c.query('insert into public.nyx_migrations (name) values ($1)', [f]);
        await c.query('commit');
        applied.push(f);
        if (f.startsWith('000_')) await checkRoles(c);
      } catch (e) {
        await c.query('rollback');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
    if (opts.backupPassword) await ensureBackupRole(c, opts.backupPassword);
    await checkRoles(c); // every run, so roles changed behind our back are caught on the next start
    await checkForceRls(c);
    if (opts.setAppPassword !== false) await retryRoleWrite(() => c.query(`alter role nyx_app password ${c.escapeLiteral(appPassword)}`));
  } finally {
    await c.query('select pg_advisory_unlock(7001)').catch(() => {});
    c.release();
  }
  if (skipped.length) console.log(`skipped (pgvector is not available, meaning search stays off): ${skipped.join(', ')}`);
  return applied;
}

/** Role catalog rows can be touched concurrently by other databases' role grants: retry the known benign race. */
async function retryRoleWrite(fn: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { await fn(); return; } catch (e) {
      if (attempt >= 20 || !/tuple concurrently updated/.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 50 * attempt));
    }
  }
}

/**
 * nyx_backup: the login of the nightly dump. It can read every row of every table (BYPASSRLS, because row-level security is forced, and
 * pg_read_all_data) and can do nothing else: no write, no role, no database. Created here, with the password from the migrate step's settings.
 */
export async function ensureBackupRole(c: pg.PoolClient, password: string): Promise<void> {
  if (Buffer.byteLength(password) < 16) throw new Error('NYX_BACKUP_DB_PASSWORD must be at least 16 characters');
  await retryRoleWrite(async () => {
    if (!(await c.query("select 1 from pg_roles where rolname = 'nyx_backup'")).rows.length) {
      try { await c.query('create role nyx_backup login'); } catch (e) { if (!/already exists|duplicate/.test((e as Error).message)) throw e; }
    }
  });
  await retryRoleWrite(() => c.query(`alter role nyx_backup login nosuperuser nocreatedb nocreaterole noreplication bypassrls inherit password ${c.escapeLiteral(password)}`));
  await retryRoleWrite(() => c.query('grant pg_read_all_data to nyx_backup with inherit true'));
}

/**
 * The two roles are the whole security model: fail loudly if they are not what 000 meant to create.
 * nyx_owner: no login, no superuser, no createdb/createrole/replication, BYPASSRLS on purpose (definer functions run as it).
 * nyx_app: login, no superuser/createdb/createrole/replication/bypassrls, no inherit, member of no role, and nobody is a member of nyx_owner.
 */
export async function checkRoles(c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }, names: { app: string; owner: string; backup?: string } = { app: 'nyx_app', owner: 'nyx_owner' }): Promise<void> {
  const backupName = names.backup ?? 'nyx_backup';
  const r = await c.query(
    `select rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin, rolinherit
       from pg_roles where rolname = any ($1)`, [[names.app, names.owner]]);
  const get = (n: string) => r.rows.find((x) => x.rolname === n);
  const app = get(names.app); const owner = get(names.owner);
  const bad: string[] = [];
  if (!app) bad.push(`role ${names.app} is missing`);
  if (!owner) bad.push(`role ${names.owner} is missing`);
  if (app) {
    if (app.rolsuper) bad.push('is a superuser');
    if (app.rolcreaterole) bad.push('can create roles');
    if (app.rolcreatedb) bad.push('can create databases');
    if (app.rolreplication) bad.push('can replicate');
    if (app.rolbypassrls) bad.push('bypasses row-level security');
    if (app.rolinherit) bad.push('inherits privileges');
    if (!app.rolcanlogin) bad.push('cannot log in');
  }
  const out = bad.filter((b) => !b.startsWith('role ')).map((b) => `role ${names.app} ${b}`);
  out.push(...bad.filter((b) => b.startsWith('role ')));
  if (owner) {
    if (owner.rolsuper) out.push(`role ${names.owner} is a superuser`);
    if (owner.rolcreaterole) out.push(`role ${names.owner} can create roles`);
    if (owner.rolcreatedb) out.push(`role ${names.owner} can create databases`);
    if (owner.rolreplication) out.push(`role ${names.owner} can replicate`);
    if (owner.rolcanlogin) out.push(`role ${names.owner} can log in`);
    if (!owner.rolbypassrls) out.push(`role ${names.owner} does not bypass row-level security (definer functions need that)`);
  }
  if (app && owner) {
    const m = await c.query(
      `select m.roleid::regrole::text as role, m.member::regrole::text as member from pg_auth_members m
        where m.member = $1::regrole or m.roleid = $2::regrole`, [names.app, names.owner]);
    for (const x of m.rows) out.push(`role membership ${x.member} in ${x.role}: ${names.app} must be a member of nothing and nobody a member of ${names.owner}`);
  }
  const bk = await c.query(
    `select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin from pg_roles where rolname = $1`, [backupName]);
  if (bk.rows[0]) {
    const b = bk.rows[0];
    if (b.rolsuper) out.push(`role ${backupName} is a superuser`);
    if (b.rolcreaterole) out.push(`role ${backupName} can create roles`);
    if (b.rolcreatedb) out.push(`role ${backupName} can create databases`);
    if (b.rolreplication) out.push(`role ${backupName} can replicate`);
    if (!b.rolbypassrls) out.push(`role ${backupName} does not bypass row-level security (the dump would be incomplete)`);
    if (!b.rolcanlogin) out.push(`role ${backupName} cannot log in`);
    const m = await c.query(
      `select m.roleid::regrole::text as role, m.member::regrole::text as member from pg_auth_members m where m.member = $1::regrole or m.roleid = $1::regrole`, [backupName]);
    for (const x of m.rows) if (!(x.member === backupName && x.role === 'pg_read_all_data')) out.push(`role membership ${x.member} in ${x.role}: ${backupName} may be a member of pg_read_all_data only, and nobody a member of nyx_backup`);
  }
  if (out.length) throw new Error(`database roles are not as expected: ${out.join('; ')}`);
}

/** What the migrate role must be able to do. Checked first, so a refusal is one clear message instead of a half-applied run. */
export async function preflight(c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }, roles = ['nyx_owner', 'nyx_app']): Promise<void> {
  const me = (await c.query(`select r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb, has_database_privilege(current_database(), 'CREATE') as can_create,
                                    has_schema_privilege('public', 'CREATE') as can_public, to_regclass('public.nyx_migrations') is not null as has_table
                               from pg_roles r where r.rolname = current_user`)).rows[0];
  if (me.rolsuper) return;
  const missing: string[] = [];
  if (!me.has_table && !me.can_public) missing.push('create tables in schema public (the list of applied migrations lives there; on Postgres 15 and later this needs a grant, or use the database owner)');
  // Both roles already there (made by an admin earlier): nothing more to create, so nothing more to check.
  if ((await c.query(`select count(*)::int as n from pg_roles where rolname = any ($1)`, [roles])).rows[0].n === roles.length) return finish(me.rolname, missing);
  if (!me.rolcreaterole) missing.push('create roles (nyx_owner and nyx_app)');
  if (!me.can_create) missing.push('create schemas in this database');
  // nyx_owner needs BYPASSRLS, which only a superuser may grant on most hosts; checked by trying, inside a rolled-back transaction.
  if (!missing.length) {
    await c.query('begin');
    try { await c.query(`create role nyx_preflight_probe_${randomBytes(4).toString('hex')} nologin bypassrls`); }
    catch { missing.push('create a role with BYPASSRLS (nyx_owner needs it, for the definer functions that run row-level security)'); }
    finally { await c.query('rollback'); }
  }
  finish(me.rolname, missing);
}
function finish(user: string, missing: string[]) {
  if (missing.length) {
    throw new Error(`the database user in NYX_ADMIN_URL (${user}) is not allowed to: ${missing.join('; ')}. Use the database's admin user for the migrate step, or ask its owner to grant these. Nothing was changed.`);
  }
}

/**
 * pgvector: true when the extension is installed (installing it when the server offers it), false when the server does not offer it
 * (meaning search stays off). Offered but refused is an error: the person who set this up wanted it and should hear that it did not work.
 */
export async function ensureVector(c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }): Promise<boolean> {
  if ((await c.query(`select 1 from pg_extension where extname = 'vector'`)).rows.length) return true;
  if (!(await c.query(`select 1 from pg_available_extensions where name = 'vector'`)).rows.length) return false;
  try {
    await c.query('create extension vector schema public');
    return true;
  } catch (e) {
    throw new Error(`pgvector is offered by this database server but creating it was refused (${(e as Error).message}). Create it once as the admin user ("create extension vector"), or set NYX_VECTOR=off to run without meaning search.`);
  }
}

/** Row-level security must be enabled AND forced on every table in schema nyx (forced: so even the table owner is held to the policies). */
export async function checkForceRls(c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }): Promise<void> {
  const r = await c.query(`select c.relname from pg_class c where c.relnamespace = 'nyx'::regnamespace and c.relkind in ('r', 'p')
                            and not (c.relrowsecurity and c.relforcerowsecurity) order by 1`);
  if (r.rows.length) throw new Error(`row-level security is not enabled and forced on: ${r.rows.map((x) => x.relname).join(', ')}`);
}
