// Resets and seeds the end-to-end database (nyx_e2e): ana (curator of Atlas and of the company), ben (Atlas member), cleo (outside Atlas).
// Each person has a Mine page and an open item, so isolation tests never pass on empty data.
// Run: npm run e2e:seed   (NYX_ADMIN_BASE like postgres://nyx_admin:...@127.0.0.1:55432, NYX_APP_PASSWORD; compose defaults otherwise)
// Safety: NYX_ADMIN_BASE must be the server only (no database, no options); the server must hold no database besides nyx_e2e, postgres, templates and nyx_test*/nyx_t_* ones.
// Invented data only. It refuses to touch any database that is not named nyx_e2e (or nyx_t_* for tests).
import pg from 'pg';
import { migrate } from '../src/migrate.ts';

const COMPANY = '00000000-0000-0000-0000-00000000c0c0';

// Only these are ever reset (dropped and recreated). nyx_test* databases may be present on the server, but are never touched.
const RESET_OK = /^(nyx_e2e|nyx_t_[0-9a-f]+)$/;
const ALWAYS_OK = (n: string) => n === 'postgres' || n === 'template0' || n === 'template1' || RESET_OK.test(n) || /^nyx_test/.test(n);

/** The server address with no database and no options: only user, password, host and port. Anything else is refused. */
function serverUrl(adminBase: string): URL {
  let u: URL;
  try { u = new URL(adminBase); } catch { throw new Error('refusing to run: NYX_ADMIN_BASE is not a valid address'); }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error('refusing to run: NYX_ADMIN_BASE must be a postgres:// address');
  if ((u.pathname !== '' && u.pathname !== '/') || u.search !== '' || u.hash !== '')
    throw new Error('refusing to run: NYX_ADMIN_BASE must be the server only (postgres://user:password@host:port), with no database name and no options');
  return u;
}
const urlFor = (base: URL, db: string) => { const u = new URL(base.toString()); u.pathname = `/${db}`; return u.toString(); };

/**
 * acceptDatabases: names of other databases on the server that the caller knows about and accepts (tests only; the CLI never passes it).
 * Returns passwordReset: true only when this run created the nyx_app role (only then is its password set).
 */
export async function resetAndSeed(o: { adminBase: string; dbName: string; appPassword: string; acceptDatabases?: string[] }): Promise<{ passwordReset: boolean }> {
  if (!RESET_OK.test(o.dbName)) throw new Error(`refusing to reset database "${o.dbName}": only nyx_e2e is ever reset`);
  const base = serverUrl(o.adminBase);
  const boot = new pg.Client({ connectionString: urlFor(base, 'postgres') });
  await boot.connect();
  let roleExisted: boolean;
  try {
    const cur = (await boot.query('select current_database() as d')).rows[0].d;
    if (cur !== 'postgres') throw new Error(`refusing to run: connected to "${cur}", expected postgres`);
    const others = (await boot.query('select datname from pg_database order by datname')).rows.map((r) => r.datname as string)
      .filter((n) => !ALWAYS_OK(n) && !(o.acceptDatabases ?? []).includes(n));
    if (others.length) throw new Error(`refusing to run: this server also holds other databases (${others.join(', ')}). The e2e seed only runs on a server that holds nothing but nyx_e2e (and postgres, templates, nyx_test*/nyx_t_* test databases)`);
    roleExisted = (await boot.query("select 1 from pg_roles where rolname = 'nyx_app'")).rowCount === 1;
    await boot.query('select pg_advisory_lock(7001)'); // dropping a database touches shared catalogs, like role setup
    await boot.query(`drop database if exists ${o.dbName} with (force)`);
    await boot.query(`create database ${o.dbName}`);
    await boot.query('select pg_advisory_unlock(7001)');
  } finally { await boot.end(); }
  const pool = new pg.Pool({ connectionString: urlFor(base, o.dbName), max: 2 });
  try {
    const cur = (await pool.query('select current_database() as d')).rows[0].d;
    if (cur !== o.dbName) throw new Error(`refusing to run: connected to "${cur}", expected ${o.dbName}`);
    // Roles are cluster-wide: the app password is set only when this run created the role.
    await migrate(pool, o.appPassword, { setAppPassword: !roleExisted });
    const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
    const user = async (h: string, n: string) => (await q('insert into nyx.users (handle, display_name) values ($1,$2) returning id', [h, n]))[0].id as string;
    const ana = await user('ana', 'Ana'); const ben = await user('ben', 'Ben'); const cleo = await user('cleo', 'Cleo');
    const atlas = (await q("insert into nyx.teams (name) values ('Atlas') returning id"))[0].id as string;
    await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true),($1,$3,false)', [atlas, ana, ben]);
    await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [COMPANY, ana]);
    await q("insert into nyx.config (key, value) values ('company_name', 'Acme Example')");
    const add = async (place: 'mine' | 'team' | 'company', owner: string, title: string, one: string, body: string, extra: { aliases?: string[]; section?: string; review?: string } = {}) =>
      (await q(
        `insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, section, source, source_date, checked_date, review_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'2031-03-01',$11) returning id`,
        [place, owner, place === 'team' ? atlas : null, title, one, extra.aliases ?? [], body, extra.section ?? null,
         place === 'mine' ? null : 'example notebook', place === 'mine' ? null : '2031-03-01', extra.review ?? '2999-01-01']))[0].id as string;
    await add('company', ana, 'Refund policy', 'Company rule for refunds.', 'Refunds over 500 need a second person. See [[Refund letters]].', { aliases: ['returns policy'] });
    await add('company', ana, 'Refund letters', 'Templates for refund letters.', 'Use the short template. Back to [[Refund policy|the policy]].');
    await add('company', ana, 'Opening hours', 'When we are open.', 'Nine to five on weekdays.', { section: 'Basics' });
    await add('team', ana, 'Refund limits', 'Who signs off in Atlas.', 'Over 800 needs Ana. The company rule is in [[Refund policy]]; letters are in [[Refund letters]].', { aliases: ['refund approval'], section: 'Returns' });
    await add('team', ben, 'Weekend cover', 'Who is on the phones.', 'Ana on Saturday, Ben on Sunday. See [[Refund limits]].', { section: 'Phones' });
    await add('team', ana, 'Old checklist', 'Needs a look.', 'Check the list. See [[Weekend cover]].', { review: '2001-01-01', section: 'Phones' });
    await add('mine', ben, 'Ben notes', 'Private notes.', 'Ask Ana about [[Refund limits]] and [[Refund policy]].');
    await add('mine', cleo, 'Cleo notes', 'Private notes.', 'Read [[Refund policy]] first.');
    const anaNotes = await add('mine', ana, 'Ana notes', 'Private notes.', 'Check [[Refund limits]] before the Atlas review.');
    await q("update nyx.pages set opened_at = '2031-03-02T09:00:00Z' where id = $1", [anaNotes]);
    // The home draws Mine data only after set-up; ana and ben are set up, cleo is not (the Welcome case).
    await q("update nyx.users set time_zone = 'America/Chicago' where id = any($1)", [[ana, ben]]);
    await q("insert into nyx.setup (user_id, answers, done, done_at) values ($1, '{}', true, '2031-03-01T08:00:00Z'), ($2, '{}', true, '2031-03-01T08:00:00Z')", [ana, ben]);
    // Open items (no writer exists yet): each person has their own, so isolation checks have data to compare.
    await q("insert into nyx.open_items (owner_user, text, due_date) values ($1, 'Send the refund summary', '2031-03-10'), ($2, 'Read the refund letters', null), ($3, 'Ask about refunds', null)", [ana, ben, cleo]);
  } finally { await pool.end(); }
  return { passwordReset: !roleExisted };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const adminBase = process.env.NYX_ADMIN_BASE ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
  const appPassword = process.env.NYX_APP_PASSWORD ?? 'nyx_app_dev_only';
  await resetAndSeed({ adminBase, dbName: 'nyx_e2e', appPassword });
  console.log('nyx_e2e reset and seeded: ana (curator of Atlas and the company), ben (Atlas member), cleo (outside Atlas)');
}
