import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/migrate.ts';

// Roles are cluster-wide, advisory locks are per database. On a FRESH server, databases migrating at once must not
// fail on "duplicate key ... pg_authid_rolname_index". Needs a server with no nyx roles, so it starts its own
// throwaway postgres container (skipped when docker is not usable).
const PORT = 56000 + (process.pid % 900);
const NAME = `nyx-race-${process.pid}`;
const docker = (...a: string[]) => execFileSync('sudo', ['-n', 'docker', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let up = false;
beforeAll(async () => {
  try {
    docker('run', '--rm', '-d', '--name', NAME, '-e', 'POSTGRES_PASSWORD=race', '-p', `127.0.0.1:${PORT}:5432`, 'postgres:16.15-bookworm');
  } catch { return; }
  up = true;
  for (let i = 0; i < 150; i++) {
    try { const c = new pg.Client({ connectionString: `postgres://postgres:race@127.0.0.1:${PORT}/postgres` }); await c.connect(); await c.query('select 1'); await c.end(); break; }
    catch { await new Promise((r) => setTimeout(r, 200)); }
  }
}, 60000);
afterAll(() => { if (up) try { docker('stop', '-t', '1', NAME); } catch { /* already gone */ } });

describe('parallel migrations of different databases on a fresh server', () => {
  it('all succeed (role creation tolerates a concurrent creator)', async (ctx) => {
    if (!up) return ctx.skip();
    const base = `postgres://postgres:race@127.0.0.1:${PORT}`;
    const names = Array.from({ length: 6 }, (_, i) => `race_${i}`);
    const boot = new pg.Client({ connectionString: `${base}/postgres` });
    await boot.connect();
    for (const n of names) await boot.query(`create database ${n}`);
    await boot.end();
    const pools = names.map((n) => new pg.Pool({ connectionString: `${base}/${n}`, max: 2 }));
    try {
      const res = await Promise.allSettled(pools.map((p) => migrate(p, 'race_pw')));
      expect(res.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    } finally { await Promise.all(pools.map((p) => p.end())); }
  }, 120000);
});
