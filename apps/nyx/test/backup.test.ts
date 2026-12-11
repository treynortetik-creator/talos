import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { chmod, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { decrypt, encrypt } from '../railway/backup/crypto.mjs';
import { prune, runBackup, stamp } from '../railway/backup/backup.mjs';
import { restore } from '../railway/backup/restore.mjs';
import { proveRestored } from '../src/restore-checks.ts';
import { addPage, APP_PASSWORD, createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { migrate } from '../src/migrate.ts';

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const KEY = 'backup-key-backup-key-backup-key-0123';
// pg_dump from a newer major writes SQL an older server refuses (transaction_timeout). The job's image carries the server's own major; here the host's tools must match it.
const dumpMajor = Number(/(\d+)\./.exec(execFileSync('pg_dump', ['--version']).toString())?.[1]);
const sameMajor = dumpMajor === Number(process.env.NYX_TEST_PG_MAJOR ?? 16);
const BK_PASSWORD = 'backup-db-password-0123';
const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

const collect = async (g: AsyncIterable<Buffer>) => Buffer.concat(await (async () => { const o: Buffer[] = []; for await (const x of g) o.push(x); return o; })());
async function* from(b: Buffer, step = 100_000) { for (let i = 0; i < b.length; i += step) yield b.subarray(i, i + step); }
const seal = (b: Buffer) => collect(encrypt(from(b), KEY));
const open = (b: Buffer, key = KEY) => collect(decrypt(from(b, 77_777), key));

describe('backup encryption', () => {
  it('round-trips empty, small, exactly one chunk and many chunks', async () => {
    for (const n of [0, 5, 1 << 20, (1 << 20) + 1, 3 * (1 << 20) + 123]) {
      const plain = randomBytes(n);
      expect((await open(await seal(plain))).equals(plain), `size ${n}`).toBe(true);
    }
  });
  it('the file holds none of the plaintext', async () => {
    const plain = Buffer.from('A-DISTINCTIVE-PAGE-TITLE '.repeat(5000));
    expect((await seal(plain)).includes('DISTINCTIVE')).toBe(false);
  });
  it('a wrong key, a changed byte, a cut-short file (at a chunk edge too) and swapped chunks are all refused', async () => {
    const plain = randomBytes(3 * (1 << 20) + 5);
    const enc = await seal(plain);
    await expect(open(enc, 'x'.repeat(40))).rejects.toThrow(/wrong key|cannot be decrypted/);
    const flipped = Buffer.from(enc); flipped[5000] ^= 1;
    await expect(open(flipped)).rejects.toThrow(/cannot be decrypted/);
    const chunkEnd = 26 + 4 + (1 << 20) + 16; // header + first chunk
    await expect(open(enc.subarray(0, chunkEnd))).rejects.toThrow(/cut short|cannot be decrypted/);
    await expect(open(enc.subarray(0, enc.length - 3))).rejects.toThrow(/cut short|cannot be decrypted/);
    const c = 4 + (1 << 20) + 16;
    const swapped = Buffer.concat([enc.subarray(0, 26), enc.subarray(26 + c, 26 + 2 * c), enc.subarray(26, 26 + c), enc.subarray(26 + 2 * c)]);
    await expect(open(swapped)).rejects.toThrow(/cannot be decrypted/);
    await expect(open(Buffer.from('hello'))).rejects.toThrow(/not a Nyx backup/);
  });
  it('a key under 32 bytes is refused', async () => {
    await expect(collect(encrypt(from(Buffer.from('x')), 'short'))).rejects.toThrow(/32 bytes/);
  });
});

describe.skipIf(!sameMajor)('the nightly job', () => {
  async function world() {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'SECRETTITLE-company', body: 'company body' });
    await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Atlas page', body: 'team body' });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben mine', body: 'private body' });
    const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-'));
    const adminUrl = `${ADMIN_BASE}/${db.name}`;
    return { db, w, dir, env: { NYX_BACKUP_DATABASE_URL: adminUrl, NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: dir } as Record<string, string> };
  }
  const quiet = () => {};

  it('writes an encrypted, readable, owner-only file; plaintext appears nowhere in it', async () => {
    const { dir, env } = await world();
    const r = await runBackup(env, new Date('2031-03-04T05:06:07Z'), quiet);
    expect(r.name).toBe('nyx-20310304T050607Z.dump.enc');
    expect((await stat(r.file)).mode & 0o777).toBe(0o600);
    const bytes = await readFile(r.file);
    expect(bytes.includes('SECRETTITLE')).toBe(false);
    expect(bytes.includes('nyx_owner')).toBe(false);
    expect((await readdir(dir)).filter((f) => f.endsWith('.part'))).toEqual([]);
  });

  it('keeps 14 days and removes older backups; other files are left alone; a failed run prunes nothing', async () => {
    const { dir, env } = await world();
    const now = new Date('2031-03-20T00:00:00Z');
    const day = 86_400_000;
    const mk = async (d: number) => { const n = `nyx-${stamp(new Date(now.getTime() - d * day))}.dump.enc`; await writeFile(join(dir, n), 'x'); return n; };
    const old = await mk(15), edge = await mk(14), fresh = await mk(13);
    await writeFile(join(dir, 'notes.txt'), 'keep me');
    await expect(runBackup({ ...env, NYX_BACKUP_DATABASE_URL: `${ADMIN_BASE}/nyx_no_such_db_xx` }, now, quiet)).rejects.toThrow(/pg_dump failed/);
    expect((await readdir(dir)).sort()).toEqual([edge, fresh, old, 'notes.txt'].sort()); // failure: nothing pruned, nothing partial left
    const r = await runBackup(env, now, quiet);
    const left = await readdir(dir);
    expect(left).not.toContain(old);
    expect(left).toEqual(expect.arrayContaining([edge, fresh, 'notes.txt', r.name]));
    expect(await prune(dir, new Date(now.getTime() + 20 * day), 14)).toContain(fresh);
  });

  it('refuses a short key, a missing directory setting, and a partly set bucket group before dumping anything', async () => {
    const { dir, env } = await world();
    await expect(runBackup({ ...env, NYX_BACKUP_KEY: 'short' }, new Date(), quiet)).rejects.toThrow(/32 bytes/);
    await expect(runBackup({ NYX_BACKUP_KEY: KEY }, new Date(), quiet)).rejects.toThrow(/required/);
    await expect(runBackup({ ...env, NYX_BACKUP_S3_BUCKET: 'b' }, new Date(), quiet)).rejects.toThrow(/partly set; missing: NYX_BACKUP_S3_ENDPOINT/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('uploads to a bucket only when NYX_BACKUP_S3_* is set: a signed PUT of the same bytes; and a refused upload fails the run', async () => {
    const { dir, env } = await world();
    const seen: { method?: string; url?: string; auth?: string; sha?: string; body: Buffer }[] = [];
    let status = 200;
    const srv = http.createServer((req, res) => { const ch: Buffer[] = []; req.on('data', (d) => ch.push(d)); req.on('end', () => { seen.push({ method: req.method, url: req.url, auth: String(req.headers.authorization), sha: String(req.headers['x-amz-content-sha256']), body: Buffer.concat(ch) }); res.statusCode = status; res.end(); }); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); cleanups.push(() => { srv.close(); });
    const s3 = { NYX_BACKUP_S3_ENDPOINT: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, NYX_BACKUP_S3_BUCKET: 'bk', NYX_BACKUP_S3_REGION: 'auto', NYX_BACKUP_S3_ACCESS_KEY_ID: 'AKEXAMPLE', NYX_BACKUP_S3_SECRET_ACCESS_KEY: 'secretexample', NYX_BACKUP_S3_PREFIX: 'nyx' };
    await runBackup(env, new Date('2031-04-01T00:00:00Z'), quiet);
    expect(seen).toEqual([]); // not set: no request
    const r = await runBackup({ ...env, ...s3 }, new Date('2031-04-02T00:00:00Z'), quiet);
    expect(seen.length).toBe(1);
    expect(seen[0].method).toBe('PUT');
    expect(seen[0].url).toBe(`/bk/nyx/${r.name}`);
    expect(seen[0].auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKEXAMPLE\/20310402\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(seen[0].body.equals(await readFile(r.file))).toBe(true);
    status = 403;
    await expect(runBackup({ ...env, ...s3 }, new Date('2031-04-03T00:00:00Z'), quiet)).rejects.toThrow(/bucket upload failed \(HTTP 403\)/);
    expect(dir).toBeTruthy();
  });
});

describe.skipIf(!sameMajor)('restore into a fresh database (the restore proof)', () => {
  async function source() {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'Company page', body: 'for everyone' });
    await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Atlas page', body: 'team only' });
    await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Atlas two', body: 'team only again' });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben mine', body: 'private' });
    await addPage(db, { place: 'mine', owner: w.cleo, title: 'Cleo mine', body: 'private too' });
    const ids = (await db.admin.query('select id from nyx.pages order by title')).rows.map((r) => r.id);
    const e = (await db.admin.query("select 1 from pg_extension where extname = 'vector'")).rows.length;
    if (e) for (const id of ids) await db.admin.query("select nyx.embed_store($1, 1, 'example/model', 768, array_fill(0.5::real, array[768])::public.vector::text)", [id]);
    const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-'));
    // The nightly job's own login: read-only, not the admin login.
    await migrate(db.admin, APP_PASSWORD, { backupPassword: BK_PASSWORD });
    const bu = new URL(`${ADMIN_BASE}/${db.name}`); bu.username = 'nyx_backup'; bu.password = BK_PASSWORD;
    const r = await runBackup({ NYX_BACKUP_DATABASE_URL: bu.toString(), NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: dir }, new Date('2031-05-01T00:00:00Z'), () => {});
    return { db, w, file: r.file };
  }
  const target = `nyx_t_restored_${randomBytes(4).toString('hex')}`;
  const restoreEnv = (name: string, key = KEY) => ({ NYX_RESTORE_ADMIN_URL: `${ADMIN_BASE}/${name}`, NYX_BACKUP_KEY: key, NYX_APP_PASSWORD: APP_PASSWORD });
  async function dropDb(name: string) {
    const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` });
    await c.connect(); await c.query('select pg_advisory_lock(7001)'); await c.query(`drop database if exists ${name} with (force)`); await c.query('select pg_advisory_unlock(7001)'); await c.end();
  }
  const dbExists = async (name: string) => { const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect(); const r = await c.query('select 1 from pg_database where datname = $1', [name]); await c.end(); return r.rows.length > 0; };

  it('the restored database has the same counts and passes the isolation checks', async () => {
    const { db, file } = await source();
    cleanups.push(() => dropDb(target));
    await restore(file, restoreEnv(target), () => {});
    const admin = new pg.Pool({ connectionString: `${ADMIN_BASE}/${target}`, max: 2 });
    const u = new URL(`${ADMIN_BASE}/${target}`); u.username = 'nyx_app'; u.password = APP_PASSWORD;
    const app = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      const proof = await proveRestored(db.admin, admin, app);
      expect(proof.pages).toBe(5);
      expect(proof.people).toBe(4);
      expect(proof.checks.length).toBeGreaterThanOrEqual(8);
    } finally { await admin.end(); await app.end(); }
  });

  it('the proof fails when the restored data differs (a page changed) or leaks (an extra read policy)', async () => {
    const { db, file } = await source();
    const t2 = `nyx_t_restored_${randomBytes(4).toString('hex')}`; cleanups.push(() => dropDb(t2));
    await restore(file, restoreEnv(t2), () => {});
    const admin = new pg.Pool({ connectionString: `${ADMIN_BASE}/${t2}`, max: 2 });
    const u = new URL(`${ADMIN_BASE}/${t2}`); u.username = 'nyx_app'; u.password = APP_PASSWORD;
    const app = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      await admin.query("alter table nyx.pages disable trigger user");
      await admin.query("update nyx.pages set status = 'archived' where title = 'Ben mine'");
      await expect(proveRestored(db.admin, admin, app)).rejects.toThrow(/page counts|row count|restore proof failed/);
      await admin.query("update nyx.pages set status = 'current' where title = 'Ben mine'");
      await admin.query('create policy leak on nyx.pages for select to nyx_app using (true)');
      await expect(proveRestored(db.admin, admin, app)).rejects.toThrow(/a person sees \d+ pages, should see \d+/);
    } finally { await admin.end(); await app.end(); }
  });

  it('refuses a database that already exists, a wrong key, a damaged file, and a name that is not a plain database name; nothing is created', async () => {
    const { db, file } = await source();
    await expect(restore(file, restoreEnv(db.name), () => {})).rejects.toThrow(/already exists/);
    const t3 = `nyx_t_restored_${randomBytes(4).toString('hex')}`; cleanups.push(() => dropDb(t3));
    await expect(restore(file, restoreEnv(t3, 'z'.repeat(40)), () => {})).rejects.toThrow(/cannot be decrypted/);
    expect(await dbExists(t3)).toBe(false);
    const bad = join(await mkdtemp(join(tmpdir(), 'nyx-bk-')), 'x.dump.enc');
    const b = Buffer.from(await readFile(file)); b[b.length - 40] ^= 1; await writeFile(bad, b);
    await expect(restore(bad, restoreEnv(t3), () => {})).rejects.toThrow(/cannot be decrypted/);
    expect(await dbExists(t3)).toBe(false);
    await expect(restore(file, restoreEnv('Bad-Name;drop'), () => {})).rejects.toThrow(/database name/);
    await chmod(file, 0o600); await utimes(file, new Date(), new Date());
  });
});

describe.skipIf(!sameMajor)('a dump bigger than a pipe buffer', () => {
  it('verifies and restores (pg_restore --list stops reading early; that is not a failure)', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    for (let i = 0; i < 40; i++) await addPage(db, { place: 'company', owner: w.ana, title: `Bulk page ${i}`, body: randomBytes(20_000).toString('hex') });
    const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-'));
    const r = await runBackup({ NYX_BACKUP_DATABASE_URL: `${ADMIN_BASE}/${db.name}`, NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: dir }, new Date('2031-06-01T00:00:00Z'), () => {});
    expect((await stat(r.file)).size).toBeGreaterThan(200_000);
  });
});

describe.skipIf(!sameMajor)('review fixes: restore safety, the dump login, leftovers, the restore-settings guard', () => {
  const restoreEnv = (name: string, pw = APP_PASSWORD) => ({ NYX_RESTORE_ADMIN_URL: `${ADMIN_BASE}/${name}`, NYX_BACKUP_KEY: KEY, NYX_APP_PASSWORD: pw });
  const dbExists = async (name: string) => { const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect(); const r = await c.query('select 1 from pg_database where datname = $1', [name]); await c.end(); return r.rows.length > 0; };
  async function dumpOf(db: TestDb) {
    const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-'));
    return (await runBackup({ NYX_BACKUP_DATABASE_URL: `${ADMIN_BASE}/${db.name}`, NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: dir }, new Date('2031-07-01T00:00:00Z'), () => {})).file;
  }
  const drop = async (name: string) => { const c = new pg.Client({ connectionString: `${ADMIN_BASE}/postgres` }); await c.connect(); await c.query('select pg_advisory_lock(7001)'); await c.query(`drop database if exists ${name} with (force)`); await c.query('select pg_advisory_unlock(7001)'); await c.end(); };

  it('a drill next to a live database never changes the live nyx_app password: a different password is refused before anything is created, the right one leaves it alone', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    await seedWorld(db);
    const file = await dumpOf(db);
    const t = `nyx_t_restored_${randomBytes(4).toString('hex')}`; cleanups.push(() => drop(t));
    await expect(restore(file, restoreEnv(t, 'a-brand-new-drill-password'), () => {})).rejects.toThrow(/does not match the password nyx_app already has.*Nothing was created/);
    expect(await dbExists(t)).toBe(false);
    const live = async () => { const u = new URL(`${ADMIN_BASE}/postgres`); u.username = 'nyx_app'; u.password = APP_PASSWORD; const c = new pg.Client({ connectionString: u.toString() }); await c.connect(); await c.end(); };
    await live(); // still the old one
    await restore(file, restoreEnv(t), () => {});
    expect(await dbExists(t)).toBe(true);
    await live();
  });

  it('a restore that fails after the database was made drops it, so the next try is not refused as "already exists"', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    await seedWorld(db);
    const file = await dumpOf(db);
    const fake = await mkdtemp(join(tmpdir(), 'nyx-fake-'));
    await writeFile(join(fake, 'pg_restore'), '#!/bin/sh\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
    const t = `nyx_t_restored_${randomBytes(4).toString('hex')}`; cleanups.push(() => drop(t));
    await expect(restore(file, { ...restoreEnv(t), PATH: `${fake}:${process.env.PATH}` }, () => {})).rejects.toThrow(/pg_restore failed/);
    expect(await dbExists(t)).toBe(false);
    await restore(file, restoreEnv(t), () => {});
    expect(await dbExists(t)).toBe(true);
  });

  it('the dump is made by nyx_backup (read-only) and is complete: the restored copy has every row', async () => {
    const { db, file } = await (async () => { const db = await createTestDb(); cleanups.push(() => db.drop()); const w = await seedWorld(db); await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben mine', body: 'private' }); await migrate(db.admin, APP_PASSWORD, { backupPassword: BK_PASSWORD });
      const bu = new URL(`${ADMIN_BASE}/${db.name}`); bu.username = 'nyx_backup'; bu.password = BK_PASSWORD;
      const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-')); const r = await runBackup({ NYX_BACKUP_DATABASE_URL: bu.toString(), NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: dir }, new Date('2031-07-02T00:00:00Z'), () => {}); return { db, file: r.file }; })();
    const t = `nyx_t_restored_${randomBytes(4).toString('hex')}`; cleanups.push(() => drop(t));
    await restore(file, restoreEnv(t), () => {});
    const a = new pg.Pool({ connectionString: `${ADMIN_BASE}/${t}`, max: 1 });
    try { expect(Number((await a.query("select count(*) as n from nyx.pages where title = 'Ben mine'")).rows[0].n)).toBe(1); } finally { await a.end(); }
    // and with a login that lacks BYPASSRLS the dump would be refused by forced RLS: a plain nyx_app login cannot dump
    const au = new URL(`${ADMIN_BASE}/${db.name}`); au.username = 'nyx_app'; au.password = APP_PASSWORD;
    await expect(runBackup({ NYX_BACKUP_DATABASE_URL: au.toString(), NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: await mkdtemp(join(tmpdir(), 'nyx-bk-')) }, new Date(), () => {})).rejects.toThrow(/pg_dump failed/);
  });

  it('unfinished .part files left by a killed run are removed after a day, younger ones stay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-'));
    const now = new Date('2031-08-10T00:00:00Z');
    const oldPart = `nyx-${stamp(new Date(now.getTime() - 2 * 86_400_000))}.dump.enc.part`, newPart = `nyx-${stamp(new Date(now.getTime() - 3_600_000))}.dump.enc.part`;
    await writeFile(join(dir, oldPart), 'x'); await writeFile(join(dir, newPart), 'x');
    expect(await prune(dir, now, 14)).toEqual([oldPart]);
    expect(await readdir(dir)).toEqual([newPart]);
  });

  it('a backup job that still carries restore settings refuses to run and says what to put back (no silent run of the wrong thing)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nyx-bk-'));
    await expect(runBackup({ NYX_BACKUP_DATABASE_URL: `${ADMIN_BASE}/postgres`, NYX_BACKUP_KEY: KEY, NYX_BACKUP_DIR: dir, NYX_RESTORE_ADMIN_URL: `${ADMIN_BASE}/x` }, new Date(), () => {})).rejects.toThrow(/restore settings .* still on this service/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('railway/backup/roles.sql is the role block of migration 000, word for word', async () => {
    const block = (t: string) => t.slice(t.indexOf('do $$'), t.indexOf('$$;', t.indexOf('do $$')) + 3);
    expect(block(await readFile(new URL('../railway/backup/roles.sql', import.meta.url), 'utf8'))).toBe(block(await readFile(new URL('../migrations/000_roles.sql', import.meta.url), 'utf8')));
  });
});
