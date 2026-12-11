import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { railwaySettings } from './railway-settings.ts';

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const ROOT = new URL('..', import.meta.url).pathname;
const run = (args: string[], env: Record<string, string> = {}) => spawnSync('node', ['src/admin-cli.ts', ...args], { cwd: ROOT, env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });
const dbs: TestDb[] = [];
afterAll(async () => { for (const d of dbs) await d.drop(); });

describe('semantic-status', () => {
  it('prints counts only: current pages, embedded per model id and length, and what is still to do', async () => {
    const db = await createTestDb(); dbs.push(db);
    const w = await seedWorld(db);
    const canary = 'ZEBRA-CANARY-9921';
    const p1 = await addPage(db, { place: 'company', owner: w.ana, title: `Glaze ${canary}`, body: 'clay' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Tax', body: 'invoice' });
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Private', body: 'notes' });
    const env = { NYX_ADMIN_URL: `${ADMIN_BASE}/${db.name}`, NYX_PUBLIC_URL: 'https://nyx.example.com' };
    const before = run(['semantic-status'], env);
    expect(before.status, before.stderr).toBe(0);
    expect(before.stdout).toContain('pages (current): 3');
    expect(before.stdout).toContain('pending: 3');
    await db.admin.query("select nyx.embed_store($1, 1, 'example/m@abcdef012345', 768, array_fill(0.5::real, array[768])::public.vector::text) as ok", [p1]);
    const after = run(['semantic-status'], env);
    expect(after.stdout.trim().split('\n')).toEqual(['pages (current): 3', 'embedded by example/m@abcdef012345, 768 numbers: 1', 'embedded (any model): 1', 'pending: 2']);
    expect(after.stdout + after.stderr).not.toContain(canary);
    // a page that changed since it was embedded is pending again (its old vector is not counted)
    await db.admin.query("update nyx.pages set body = 'changed', version = version + 1 where id = $1", [p1]);
    const stale = run(['semantic-status'], env);
    expect(stale.stdout.trim().split('\n')).toEqual(['pages (current): 3', 'embedded (any model): 0', 'pending: 3']);
    expect(run(['semantic-status'], env).status).toBe(0); // read only: it can be run again and again
  });

  it('says so when the database has no meaning-search table', async () => {
    const db = await createTestDb(); dbs.push(db);
    await db.admin.query('drop table nyx.page_embeddings');
    const r = run(['semantic-status'], { NYX_ADMIN_URL: `${ADMIN_BASE}/${db.name}`, NYX_PUBLIC_URL: 'https://nyx.example.com' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('meaning search table: absent');
  });
});

describe('src/admin-cli.ts: admin commands for a deployed database', () => {
  it('has no default database: it refuses without NYX_ADMIN_URL and NYX_PUBLIC_URL, and the file holds no development address', () => {
    for (const env of [{} as Record<string, string>, { NYX_ADMIN_URL: `${ADMIN_BASE}/postgres` }, { NYX_PUBLIC_URL: 'https://nyx.example.com' }]) {
      const r = run(['set-password-link', 'x'], env);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/NYX_ADMIN_URL and NYX_PUBLIC_URL are required/);
    }
    expect(readFileSync(`${ROOT}src/admin-cli.ts`, 'utf8')).not.toMatch(/nyx_dev_only|127\.0\.0\.1|localhost|55432/);
  });
  it('runs a command as the owner role and prints the one-time link with the public address', async () => {
    const db = await createTestDb(); dbs.push(db);
    const env = { NYX_ADMIN_URL: `${ADMIN_BASE}/${db.name}`, NYX_PUBLIC_URL: 'https://nyx.example.com' };
    expect(run(['add-user', 'gil', 'Gil'], env).status).toBe(0);
    const r = run(['set-password-link', 'gil'], env);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toMatch(/^https:\/\/nyx\.example\.com\/choose-password#s=[A-Za-z0-9_-]+&u=gil$/);
    expect(run(['set-password-link', 'nobody'], env).status).toBe(1);
    expect(run([], env).status).toBe(1);
  });
  it('restore-proof needs its own settings and says which', () => {
    const r = run(['restore-proof'], {});
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/PROOF_SOURCE_ADMIN_URL, PROOF_RESTORED_ADMIN_URL, PROOF_APP_PASSWORD/);
  });
  it('is set up in DEPLOY.md as a one-off that never restarts, from the core image', () => {
    const j = railwaySettings('admin');
    expect(j.dockerfilePath).toBe('Dockerfile');
    expect(j.startCommand).toBe('node src/admin-cli.ts');
    expect(j.restartPolicy).toBe('never');
    expect(j.healthcheckPath).toBeUndefined();
  });
});
