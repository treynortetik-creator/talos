// Import a Markdown wiki folder into one person's own Nyx pages.
//   NYX_DATABASE_URL=<the nyx_app login> node scripts/import.ts <folder> --user <handle> --wiki <name> [--apply]
//        [--list-refused <new file>] [--allow <file>]
// DRY RUN is the default: it reads the folder and prints COUNTS ONLY. With NYX_DATABASE_URL set it also reads what is
// already stored for that person (read only), so create/update/unchanged are real; without it every note counts as new.
// --apply writes the person's own pages, as that person (never the admin login), and needs NYX_DATABASE_URL.
// --wiki is the name of this wiki ([a-z0-9-]); pages are keyed '<wiki>/<path>' so two wikis never collide.
// Both of these are off by default and print only counts:
//   --list-refused <file>  writes the paths of notes refused for secrets, with reason codes, to a NEW file (0600, never
//                          overwritten, never inside the wiki folder). Paths go to that file only, never to the output.
//   --allow <file>         paths (one per line, exact, NFC) whose secret refusal the owner overrides; counted allowed_by_owner.
// Nothing from the wiki (titles, paths, text, error messages) is ever printed; failures print a code, never a stack.
// Exit: 0 ok, 1 error, 2 usage, 3 the run finished but some notes failed or changed under it.
import pg from 'pg';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { COUNT_KEYS, ImportError } from '../src/import/common.ts';
import { PgSink, resolveUser } from '../src/import/pgsink.ts';
import { runImport, type Plan, type Sink } from '../src/import/plan.ts';

export interface CliDeps { sinkFor?: (handle: string, wiki: string) => Promise<Sink> }

const HANDLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WIKI = /^[a-z0-9-]{1,40}$/;

/** Where --list-refused may write: a new file in an existing folder that is not inside the wiki folder. Codes only. */
function listTarget(listPath: string, folder: string): string {
  let dir: string;
  try { dir = realpathSync.native(dirname(resolve(listPath))); } catch { throw new ImportError('list_unwritable'); }
  const name = basename(listPath);
  if (name === '' || name === '.' || name === '..') throw new ImportError('list_unwritable');
  const target = join(dir, name);
  let root: string | null = null;
  try { root = realpathSync.native(folder); } catch { /* the folder problem is reported later */ }
  if (root !== null && (target + sep).startsWith(root + sep)) throw new ImportError('list_inside_wiki');
  try { lstatSync(target); throw new ImportError('list_exists'); } catch (e) {
    if (e instanceof ImportError) throw e;
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ImportError('list_unwritable');
  }
  return target;
}

function writeList(target: string, plan: Plan): number {
  const rows = plan.refused.filter((r) => !/\p{Cc}/u.test(r.key)).map((r) => `${r.key}\t${r.reasons.join(',')}\n`);
  let fd = -1;
  try {
    fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    const data = Buffer.from(rows.join(''));
    for (let off = 0; off < data.length;) off += writeSync(fd, data, off);
  } catch (e) { throw new ImportError((e as NodeJS.ErrnoException).code === 'EEXIST' ? 'list_exists' : 'list_unwritable'); } finally { if (fd >= 0) closeSync(fd); }
  return rows.length;
}

const ALLOW_MAX_BYTES = 1_048_576;
/** Paths, one per line (CRLF ok, blank lines ignored), matched exactly after NFC. */
function readAllow(path: string): Set<string> {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > ALLOW_MAX_BYTES) throw new ImportError('allow_unreadable');
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < buf.length) { const got = readSync(fd, buf, n, buf.length - n, null); if (got === 0) break; n += got; }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
    return new Set(text.split(/\r?\n/).filter((l) => l !== '').map((l) => l.normalize('NFC')));
  } catch { throw new ImportError('allow_unreadable'); } finally { if (fd >= 0) closeSync(fd); }
}

/** Returns the exit code. `write` gets each output line. */
export async function runCli(argv: string[], write: (line: string) => void, deps: CliDeps = {}): Promise<number> {
  const fail = (code: string, exit: number): number => { write(`error=${code}`); return exit; };
  let folder: string; let user: string; let wiki: string; let apply: boolean; let listPath: string | undefined; let allowPath: string | undefined;
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { user: { type: 'string' }, wiki: { type: 'string' }, apply: { type: 'boolean' }, 'list-refused': { type: 'string' }, allow: { type: 'string' } } });
    if (positionals.length !== 1 || !values.user || !HANDLE.test(values.user) || !values.wiki || !WIKI.test(values.wiki)) return fail('usage', 2);
    folder = positionals[0]; user = values.user; wiki = values.wiki; apply = values.apply === true; listPath = values['list-refused']; allowPath = values.allow;
  } catch { return fail('usage', 2); }

  let sink: Sink | null = null;
  let target: string | null = null;
  let allow: Set<string> | undefined;
  try {
    if (apply && !deps.sinkFor) return fail('no_sink', 2);
    try {
      if (listPath !== undefined) target = listTarget(listPath, folder);
      if (allowPath !== undefined) allow = readAllow(allowPath);
    } catch (e) { return fail(e instanceof ImportError ? e.code : 'usage', 2); }
    sink = deps.sinkFor ? await deps.sinkFor(user, wiki) : null;
    const plan = await runImport(folder, sink, { apply, allow, onPlan: (p) => { if (target !== null) p.counts.list_refused_written = writeList(target, p); } });
    write(`nyx-import ${apply ? 'apply' : 'dry-run'}`);
    write(`store=${sink ? 'connected' : 'none (every note counts as new)'}`);
    for (const k of COUNT_KEYS) if (plan.counts[k] > 0) write(`${k}=${plan.counts[k]}`);
    write('(counts only; zero counts are not shown)');
    if (plan.counts.gone > 0) write('(gone may include renames)');
    if (plan.counts.account_like > 0) write(`${plan.counts.account_like} notes look like they hold account or ID numbers`);
    if (plan.counts.people_project_no_alias > 0) write(`suggestion: ${plan.counts.people_project_no_alias} people/project notes have no aliases`);
    return apply && (plan.counts.failed > 0 || plan.counts.changed_since_plan > 0) ? 3 : 0;
  } catch (e) {
    return fail(e instanceof ImportError ? e.code : 'internal', 1);
  } finally {
    await sink?.close?.().catch(() => {});
  }
}

/** The real write path: needs the nyx_app login in NYX_DATABASE_URL. The handle must be a known, enabled user. */
async function pgSinkFor(handle: string, wiki: string): Promise<Sink> {
  // Our own pool, not makePool: its idle-error handler prints. Nothing from the database may reach the output.
  const pool = new pg.Pool({ connectionString: process.env.NYX_DATABASE_URL, max: 2 });
  pool.on('error', () => {});
  try { return new PgSink(pool, await resolveUser(pool, handle), { wiki, ownsPool: true }); } catch (e) { await pool.end().catch(() => {}); throw e; }
}

if (import.meta.main) {
  // First of all, before anything can print: stack traces off, warnings (pg's included) off, one code for whatever escapes.
  const out = (line: string) => process.stdout.write(`${line}\n`);
  process.on('uncaughtException', () => { out('error=internal'); process.exit(1); });
  process.on('unhandledRejection', () => { out('error=internal'); process.exit(1); });
  process.removeAllListeners('warning');
  process.on('warning', () => {});
  process.exitCode = await runCli(process.argv.slice(2), out, { sinkFor: process.env.NYX_DATABASE_URL ? pgSinkFor : undefined });
}
