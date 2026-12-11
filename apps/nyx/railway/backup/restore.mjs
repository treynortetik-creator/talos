// Restores a backup file into a FRESH database. Usage: node restore.mjs <backup file>
//   NYX_RESTORE_ADMIN_URL  the target server's admin address WITH the new database's name (the database must not exist yet)
//   NYX_BACKUP_KEY         the backup key
//   NYX_APP_PASSWORD       the nyx_app login password. Roles live per SERVER, not per database, so:
//                          on a server that has no nyx_app yet (a new server) the tool creates the roles and sets this password;
//                          on a server that already has nyx_app (a drill next to the live database) the password must be the one nyx_app already has,
//                          and the tool REFUSES otherwise (it never changes the password of a role that exists, which would lock out the live app).
//   NYX_RESTORE_FILE       the backup file, instead of the argument
// Steps: check, create the roles if the server has none, create the database, pg_restore (a failed restore drops the database it just made).
// It never touches an existing database. Run the migrate step afterwards: it finds nothing to apply,
// re-checks the roles and FORCE RLS, and is the check that the restored database is the one the app expects.
import { spawn } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { decrypt, keyOk } from './crypto.mjs';

/** Runs a SQL script through psql (the image has psql, not the node pg module). Returns stdout. */
function psql(url, script, env) {
  return new Promise((res, rej) => {
    const p = spawn('psql', ['--no-psqlrc', '--no-password', '--quiet', '-v', 'ON_ERROR_STOP=1', '-tA', '--dbname', url], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    p.on('error', rej);
    p.on('exit', (c) => (c === 0 ? res(out.trim()) : rej(new Error(`psql failed: ${err.split('\n')[0]}`))));
    p.stdin.end(script);
  });
}

const ROLES_SQL = join(dirname(fileURLToPath(import.meta.url)), 'roles.sql');

export async function restore(file, env = process.env, log = (o) => console.log(JSON.stringify(o))) {
  file = file ?? env.NYX_RESTORE_FILE;
  const target = env.NYX_RESTORE_ADMIN_URL, key = env.NYX_BACKUP_KEY, appPassword = env.NYX_APP_PASSWORD;
  if (!file || !target || !appPassword) throw new Error('usage: restore.mjs <file>, with NYX_RESTORE_ADMIN_URL, NYX_BACKUP_KEY and NYX_APP_PASSWORD set');
  if (!keyOk(key)) throw new Error('NYX_BACKUP_KEY must be at least 32 bytes');
  const u = new URL(target);
  const dbName = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(dbName)) throw new Error('NYX_RESTORE_ADMIN_URL must end with the new database name (lowercase letters, digits, underscore)');
  // The whole file must decrypt before anything is created: a wrong key or a damaged file changes nothing.
  for await (const _ of decrypt(createReadStream(file), key)) { /* authenticate every chunk */ }

  const boot = new URL(target); boot.pathname = '/postgres';
  const penv = { ...process.env, ...env };
  if ((await psql(boot.toString(), `select 1 from pg_database where datname = '${dbName}'`, penv)) === '1') throw new Error(`database ${dbName} already exists: restore only into a fresh database`);
  const appExists = (await psql(boot.toString(), "select 1 from pg_roles where rolname = 'nyx_app'", penv)) === '1';
  if (appExists) {
    // The roles are already here: this server has a live Nyx. The given password must be nyx_app's own (checked by logging in as it).
    const asApp = new URL(boot); asApp.username = 'nyx_app'; asApp.password = '';
    try { await psql(asApp.toString(), 'select 1', { ...penv, PGPASSWORD: appPassword }); }
    catch { throw new Error('NYX_APP_PASSWORD does not match the password nyx_app already has on this server. Use the live one: restoring never changes it. Nothing was created.'); }
  }
  // Roles that are missing (a new server) first, then the empty database.
  await psql(boot.toString(), `${readFileSync(ROLES_SQL, 'utf8')}\ncreate database ${dbName};`, penv);
  if (!appExists) await psql(boot.toString(), "\\getenv pw NYX_APP_PASSWORD\nalter role nyx_app password :'pw';", penv);

  const p = spawn('pg_restore', ['--exit-on-error', '--no-password', '--dbname', target], { stdio: ['pipe', 'ignore', 'pipe'], env: penv });
  let err = '';
  p.stderr.on('data', (d) => { if (err.length < 3000) err += d; });
  const done = new Promise((res, rej) => { p.on('error', rej); p.on('exit', (code) => (code === 0 ? res() : rej(new Error(`pg_restore failed (exit ${code}): ${err.split('\n')[0]}`)))); });
  done.catch(() => {});
  p.stdin.on('error', () => {});
  try {
    await pipeline(Readable.from(decrypt(createReadStream(file), key)), p.stdin);
    await done;
  } catch (e) {
    // Do not leave a half-made database behind: a re-run would be refused with "already exists".
    await psql(boot.toString(), `drop database if exists ${dbName} with (force)`, penv).catch(() => {});
    throw e;
  }
  const n = await psql(target, "select count(*) from pg_class where relnamespace = 'nyx'::regnamespace and relkind = 'r'", penv);
  log({ svc: 'restore', msg: 'restored', database: dbName, tables: Number(n) });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href && process.getuid?.() === 0) {
  // The start command replaces the image's entrypoint, and the entrypoint is what drops root. Without it this would run as root.
  console.error('refusing to run as root: start this service through its entrypoint (/app/railway/backup/entrypoint.sh node /app/railway/backup/restore.mjs), which drops to an unprivileged user');
  process.exit(1);
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  restore(process.argv[2] || undefined).then(() => process.exit(0), (e) => { console.error(`restore failed: ${e.message}`); process.exit(1); });
}
