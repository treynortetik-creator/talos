import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './helpers.ts';

const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const ROOT = new URL('..', import.meta.url).pathname;
const run = (args: string[], env: Record<string, string> = {}) => spawnSync('node', ['src/admin-cli.ts', ...args], { cwd: ROOT, env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });
const dbs: TestDb[] = [];
afterAll(async () => { for (const d of dbs) await d.drop(); });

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
});
