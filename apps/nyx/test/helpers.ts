import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { withUser } from '../src/db.ts';

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
export const APP_PASSWORD = process.env.NYX_APP_PASSWORD ?? 'nyx_app_dev_only';

// Dates far from now so nothing here ever flips with the calendar.
export const PAST = '2001-01-01';
export const PAST2 = '2002-02-02';
export const FUTURE = '2999-12-31';

export interface TestDb {
  name: string;
  admin: pg.Pool; // superuser: seeding and inspection only
  app: pg.Pool; // nyx_app: what the server uses
  appUrl: string;
  drop(): Promise<void>;
}

const MIGRATIONS = new URL('../migrations/', import.meta.url);

/** The migrated database every test database is a copy of: made once per set of migrations on this server, by the first test that needs it. */
async function template(boot: pg.Client): Promise<string> {
  const hash = createHash('sha256');
  for (const f of readdirSync(MIGRATIONS).sort()) hash.update(f).update(readFileSync(new URL(f, MIGRATIONS)));
  const name = `nyx_t_7e3b1a7e${hash.digest('hex').slice(0, 12)}`; // hex only: scripts/e2e-seed.ts takes nothing else for a test database
  const fresh = `${name}00`;
  await boot.query('select pg_advisory_lock(7002)');
  try {
    if ((await boot.query('select 1 from pg_database where datname = $1', [name])).rows.length) return name;
    await boot.query(`drop database if exists ${fresh} with (force)`); // left by a run that was stopped here
    await boot.query(`create database ${fresh}`);
    const pool = new pg.Pool({ connectionString: `${ADMIN_BASE}/${fresh}`, max: 1 });
    await migrate(pool, APP_PASSWORD).finally(() => pool.end());
    await boot.query(`alter database ${fresh} rename to ${name}`);
    return name;
  } finally {
    await boot.query('select pg_advisory_unlock(7002)');
  }
}

/** fakeNow: swap in the clock a test server can move (nyx.now() reads the setting nyx.now). Production's nyx.now() is plain now(). */
export async function createTestDb(o: { fakeNow?: boolean } = {}): Promise<TestDb> {
  const name = `nyx_t_${randomBytes(6).toString('hex')}`;
  const boot = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` });
  await boot.connect();
  await boot.query(`create database ${name} template ${await template(boot)}`);
  await boot.end();
  const adminUrl = `${ADMIN_BASE}/${name}`;
  // A pool with no 'error' listener turns one idle connection ended by the server into an uncaught exception, which fails the whole run
  // with every test green (the 0.1.29 release run). The listener names the database so a stray termination shows up in the log.
  const onIdleError = (which: string) => (e: Error) => console.error(`test db ${name}: ${which} pool lost an idle connection:`, e.message);
  const admin = new pg.Pool({ connectionString: adminUrl, max: 4 });
  admin.on('error', onIdleError('admin'));
  await migrate(admin, APP_PASSWORD); // nothing left to apply: the role password and the checks
  await admin.query(readFileSync(new URL('002_admin_temp.sql', MIGRATIONS), 'utf8')); // a copy does not take the rights on the database itself
  if (o.fakeNow ?? true) {
    await admin.query(`create or replace function nyx.now() returns timestamptz language sql stable set search_path = pg_catalog as $$
      select coalesce(nullif(pg_catalog.current_setting('nyx.now', true), '')::timestamptz, pg_catalog.now()) $$`);
  }
  const u = new URL(adminUrl);
  u.username = 'nyx_app';
  u.password = APP_PASSWORD;
  const appUrl = u.toString();
  const app = new pg.Pool({ connectionString: appUrl, max: 6 });
  app.on('error', onIdleError('app'));
  return {
    name, admin, app, appUrl,
    async drop() {
      await app.end();
      await admin.end();
      const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` });
      await c.connect();
      // Dropping a database touches shared catalogs that role setup also touches: same lock as migrate().
      await c.query('select pg_advisory_lock(7001)');
      await c.query(`drop database if exists ${name} with (force)`);
      await c.query('select pg_advisory_unlock(7001)');
      await c.end();
    },
  };
}

export const COMPANY_TEAM = '00000000-0000-0000-0000-00000000c0c0';

export interface World {
  ana: string; ben: string; cleo: string; dev: string; // dev = disabled
  atlas: string;
}

/** ana: Atlas curator and company curator. ben: Atlas member. cleo: outsider. dev: disabled, Atlas member. */
export async function seedWorld(db: TestDb): Promise<World> {
  const q = async (sql: string, p: unknown[] = []) => (await db.admin.query(sql, p)).rows;
  const user = async (h: string, n: string, disabled = false) =>
    (await q('insert into nyx.users (handle, display_name, disabled) values ($1,$2,$3) returning id', [h, n, disabled]))[0].id as string;
  const ana = await user('ana', 'Ana');
  const ben = await user('ben', 'Ben');
  const cleo = await user('cleo', 'Cleo');
  const dev = await user('dev', 'Dev', true);
  const atlas = (await q("insert into nyx.teams (name) values ('Atlas') returning id"))[0].id as string;
  await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true),($1,$3,false),($1,$4,false)', [atlas, ana, ben, dev]);
  await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [COMPANY_TEAM, ana]);
  return { ana, ben, cleo, dev, atlas };
}

export interface PageSeed {
  place: 'mine' | 'team' | 'company';
  owner: string;
  team?: string | null;
  title: string;
  one_line?: string;
  aliases?: string[];
  body?: string;
  source?: string | null;
  source_date?: string | null;
  checked_date?: string | null;
  review_by?: string | null;
}

export async function addPage(db: TestDb, p: PageSeed): Promise<string> {
  const needsGov = p.place !== 'mine';
  const r = await db.admin.query(
    `insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, source, source_date, checked_date, review_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
    [p.place, p.owner, p.team ?? null, p.title, p.one_line ?? '', p.aliases ?? [], p.body ?? '',
     p.source === undefined ? (needsGov ? 'handbook' : null) : p.source,
     p.source_date === undefined ? (needsGov ? PAST : null) : p.source_date,
     p.checked_date ?? PAST, p.review_by ?? FUTURE]);
  return r.rows[0].id as string;
}

/** One statement as a user, in its own committed transaction. */
export async function as<T extends pg.QueryResultRow = any>(db: TestDb, userId: string | null, sql: string, params: unknown[] = []) {
  return withUser(db.app, userId, (c) => c.query<T>(sql, params));
}

export async function expectDbError(p: Promise<unknown>, match: RegExp) {
  let err: unknown;
  try { await p; } catch (e) { err = e; }
  if (!err) throw new Error(`expected a database error matching ${match}, got success`);
  if (!match.test(String((err as Error).message))) throw new Error(`expected ${match}, got: ${(err as Error).message}`);
}
