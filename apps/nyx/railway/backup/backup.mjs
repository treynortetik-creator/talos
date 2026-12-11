// The nightly backup job (a Railway cron service). pg_dump in custom format, encrypted, written to the volume, optionally to an S3-compatible
// bucket, and files older than NYX_BACKUP_KEEP_DAYS (default 14) removed from the volume. Exits non-zero on any failure so the run shows as failed.
// Logs counts and sizes only. Never prints the database address, the key or any data.
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { decrypt, encrypt, keyOk } from './crypto.mjs';
import { s3FromEnv, s3Put } from './s3.mjs';

export const NAME = /^nyx-(\d{8}T\d{6}Z)\.dump\.enc$/;
const PART = /^nyx-(\d{8}T\d{6}Z)\.dump\.enc\.part$/;
export const stamp = (d) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');
const parseStamp = (s) => new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);

function pgDump(url) {
  const p = spawn('pg_dump', ['--format=custom', '--no-password', '--dbname', url], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
  const done = new Promise((res, rej) => { p.on('error', rej); p.on('exit', (c) => (c === 0 ? res() : rej(new Error(`pg_dump failed (exit ${c})`)))); });
  done.catch(() => {}); // awaited later; this only stops an early failure from being reported as unhandled
  return { stream: p.stdout, done };
}

/** pg_restore --list over the decrypted file: proves the file decrypts and is a readable archive. Returns the number of entries. */
export async function verifyFile(file, key) {
  const p = spawn('pg_restore', ['--list'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  const done = new Promise((res, rej) => { p.on('error', rej); p.on('exit', (c) => (c === 0 ? res() : rej(new Error(`the backup is not a readable archive (pg_restore exit ${c})`)))); });
  done.catch(() => {});
  done.catch(() => {});
  // 1. every chunk authenticates (the whole file is read once). 2. pg_restore reads the table of contents: it may stop reading before the end of the
  // data (a closed pipe is then not an error: its exit status is what counts).
  for await (const _ of decrypt(createReadStream(file), key)) { /* authenticate */ }
  p.stdin.on('error', () => {});
  await pipeline(Readable.from(decrypt(createReadStream(file), key)), p.stdin).catch((e) => { if (e?.code !== 'EPIPE') throw e; });
  await done;
  return out.split('\n').filter((l) => /^\d+;/.test(l)).length;
}

export async function prune(dir, now, keepDays) {
  const removed = [];
  for (const f of await readdir(dir)) {
    const m = NAME.exec(f);
    if (m && now.getTime() - parseStamp(m[1]).getTime() > keepDays * 86_400_000) { await rm(join(dir, f)); removed.push(f); }
    // A run that was killed leaves its unfinished file: remove those after a day (no run lasts that long).
    const part = PART.exec(f);
    if (part && now.getTime() - parseStamp(part[1]).getTime() > 86_400_000) { await rm(join(dir, f)); removed.push(f); }
  }
  return removed;
}

export async function runBackup(env = process.env, now = new Date(), log = (o) => console.log(JSON.stringify(o))) {
  const url = env.NYX_BACKUP_DATABASE_URL, key = env.NYX_BACKUP_KEY, dir = env.NYX_BACKUP_DIR;
  if (env.NYX_RESTORE_ADMIN_URL || env.NYX_RESTORE_FILE) throw new Error('restore settings (NYX_RESTORE_ADMIN_URL, NYX_RESTORE_FILE) are still on this service, or its start command is the restore one: put the nightly settings back first (see DEPLOY.md, restore drill). No backup was made.');
  if (!url || !dir) throw new Error('NYX_BACKUP_DATABASE_URL and NYX_BACKUP_DIR are required');
  if (!keyOk(key)) throw new Error('NYX_BACKUP_KEY is required and must be at least 32 bytes');
  const keep = Number(env.NYX_BACKUP_KEEP_DAYS ?? 14);
  if (!(keep >= 1 && keep <= 3650)) throw new Error('NYX_BACKUP_KEEP_DAYS must be between 1 and 3650');
  const s3 = s3FromEnv(env); // throws on a partly set group, before anything is written
  await mkdir(dir, { recursive: true });
  const name = `nyx-${stamp(now)}.dump.enc`;
  const file = join(dir, name), part = `${file}.part`;
  const dump = pgDump(url);
  try {
    await pipeline(Readable.from(encrypt(dump.stream, key)), createWriteStream(part, { mode: 0o600 }));
    await dump.done;
    const entries = await verifyFile(part, key);
    await rename(part, file);
    const bytes = (await stat(file)).size;
    log({ at: now.toISOString(), svc: 'backup', msg: 'written', file: name, bytes, entries });
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
  const removed = await prune(dir, now, keep);
  log({ at: now.toISOString(), svc: 'backup', msg: 'pruned', removed: removed.length, keep_days: keep });
  if (s3) { await s3Put(s3, name, file, now); log({ at: now.toISOString(), svc: 'backup', msg: 'uploaded to bucket', file: name }); }
  return { file, name, removed };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href && process.getuid?.() === 0) {
  // The start command replaces the image's entrypoint, and the entrypoint is what drops root. Without it this would run as root.
  console.error('refusing to run as root: start this service through its entrypoint (/app/railway/backup/entrypoint.sh node /app/railway/backup/backup.mjs), which drops to an unprivileged user');
  process.exit(1);
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runBackup().then(() => process.exit(0), (e) => { console.error(`backup failed: ${e.message}`); process.exit(1); });
}
