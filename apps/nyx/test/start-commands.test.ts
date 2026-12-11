import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { APP_PASSWORD, createTestDb, type TestDb } from './helpers.ts';
import { railwaySettings } from './railway-settings.ts';

// Railway runs each service with the start command from its settings (the table in DEPLOY.md, set in the dashboard), and that REPLACES the image's ENTRYPOINT.
// So these run every image the way Railway does: --entrypoint <first word of the start command> and the rest as arguments, nothing from the Dockerfile's own CMD or ENTRYPOINT.
const ROOT = new URL('..', import.meta.url).pathname;
// The test database server comes from NYX_TEST_ADMIN_URL (same setting as every other test file). Without it these container tests are skipped: they never fall back to a fixed address.
const ADMIN_BASE = process.env.NYX_TEST_ADMIN_URL ?? '';
// Every docker call has a timeout: a service that wrongly runs as root and serves forever must FAIL the test, not hang it (a build is given longer).
const sudoDocker = (args: string[], opts: { input?: string; timeout?: number } = {}) => spawnSync('sudo', ['-n', 'docker', ...args], { encoding: 'utf8', maxBuffer: 50 << 20, timeout: 30_000, killSignal: 'SIGKILL', ...opts });
const docker = (...a: string[]) => { const r = sudoDocker(a, a[0] === 'build' ? { timeout: 300_000 } : {}); if (r.status !== 0) throw new Error(`docker ${a.slice(0, 3).join(' ')} failed: ${r.stderr}`); return r.stdout; };
let dockerOk = false;
try { docker('info', '--format', '{{.ServerVersion}}'); dockerOk = true; } catch { /* no docker */ }

const startCommand = (svc: string): string[] => railwaySettings(svc).startCommand.split(' ');
const free = () => new Promise<number>((res) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const containers: string[] = []; const dirs: string[] = []; const dbs: TestDb[] = [];
afterAll(async () => { for (const c of containers) sudoDocker(['rm', '-f', c]); for (const d of dirs) execFileSync('sudo', ['-n', 'rm', '-rf', d]); for (const d of dbs) await d.drop(); });

function run(image: string, svc: string, env: Record<string, string>, extra: string[] = []) {
  const [bin, ...args] = startCommand(svc);
  return sudoDocker(['run', '--rm', '--network', 'host', ...extra, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '--entrypoint', bin, image, ...args]);
}
async function serve(image: string, svc: string, env: Record<string, string>, port: number, extra: string[] = [], timeoutMs = 120_000, healthPath = '/healthz') {
  const [bin, ...args] = startCommand(svc);
  const id = docker('run', '-d', '--network', 'host', ...extra, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '--entrypoint', bin, image, ...args).trim();
  containers.push(id);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await fetch(`http://127.0.0.1:${port}${healthPath}`); if (r.ok) break; } catch { /* not yet */ }
    if (sudoDocker(['inspect', '-f', '{{.State.Running}}', id]).stdout.trim() !== 'true') throw new Error(`${svc} stopped: ${docker('logs', id)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const status = docker('exec', id, 'cat', '/proc/1/status');
  const uid = Number(/^Uid:\s+(\d+)/m.exec(status)![1]);
  return { id, uid, logs: () => docker('logs', id) };
}
const rootDir = () => { const d = mkdtempSync(join(tmpdir(), 'nyx-sc-')); execFileSync('sudo', ['-n', 'chown', 'root:root', d]); execFileSync('sudo', ['-n', 'chmod', '755', d]); dirs.push(d); return d; }; // like a Railway volume: root-owned
const owner = (p: string) => Number(execFileSync('sudo', ['-n', 'stat', '-c', '%u', p], { encoding: 'utf8' }).trim());

describe('the start commands (static)', () => {
  const SVCS = ['core', 'web', 'edge', 'embed', 'rerank', 'migrate', 'admin', 'backup'];
  it('embed, rerank and backup go through their entrypoint (TEI\'s refuses root and sets the key; backup\'s drops root)', () => {
    expect(startCommand('embed').slice(0, 2)).toEqual(['/app/entrypoint.sh', 'text-embeddings-router']);
    expect(startCommand('rerank')).toEqual(startCommand('embed'));
    expect(startCommand('backup').slice(0, 2)).toEqual(['/app/railway/backup/entrypoint.sh', 'node']);
  });
  it('DEPLOY.md\'s settings table gives every service a start command, and the drill\'s restore command also goes through the entrypoint', () => {
    const d = readFileSync(`${ROOT}DEPLOY.md`, 'utf8');
    for (const s of SVCS) expect(startCommand(s)[0], s).toMatch(/\S/);
    const drill = /start command to `([^`]*restore\.mjs)`/.exec(d)![1];
    expect(drill).toBe('/app/railway/backup/entrypoint.sh node /app/railway/backup/restore.mjs');
    expect(d).toContain(`start command back to \`${startCommand('backup').join(' ')}\``);
  });
});

describe.skipIf(!dockerOk || !ADMIN_BASE)('every image, run with exactly its Railway start command', { timeout: 300_000 }, () => {
  const build = (tag: string, file: string, ...extra: string[]) => docker('build', '-q', '-f', file, '-t', tag, ...extra, ROOT);

  for (const role of ['embed', 'rerank']) {
    it(`${role}: its start command runs as an unprivileged user, serves /health, and refuses calls without the key`, async () => {
      build(`nyx-test-${role}`, `railway/${role}.Dockerfile`);
      const port = await free();
      const key = 'k'.repeat(40);
      const m = await serve(`nyx-test-${role}`, role, { NYX_MODEL_KEY: key, PORT: String(port) }, port, [], 120_000, '/health');
      expect(m.uid).toBe(10001);
      expect((await fetch(`http://127.0.0.1:${port}/info`)).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/info`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(200);
      expect(m.logs()).not.toContain(key); // TEI prints its whole start-up settings, API key included: the entrypoint's filter hides it
      expect(m.logs()).toContain('[key hidden]');
    }, 240_000);

    it(`${role}: starts and serves with no network at all (the model is in the image), and on :: when NYX_MODEL_HOST says so`, async () => {
      build(`nyx-test-${role}`, `railway/${role}.Dockerfile`);
      const [bin, ...args] = startCommand(role);
      const id = docker('run', '-d', '--network', 'none', '-e', `NYX_MODEL_KEY=${'k'.repeat(40)}`, '-e', 'NYX_MODEL_HOST=::', '--entrypoint', bin, `nyx-test-${role}`, ...args).trim();
      containers.push(id);
      const end = Date.now() + 120_000;
      let ok = false;
      while (Date.now() < end && !ok) {
        const r = sudoDocker(['exec', id, 'curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', 'http://[::1]:8080/health']);
        ok = r.stdout === '200';
        if (!ok) await new Promise((x) => setTimeout(x, 500));
      }
      expect(ok, docker('logs', id)).toBe(true);
      expect(docker('logs', id)).not.toContain('huggingface.co'); // nothing is asked of the model hub at start
    }, 240_000);
  }

  it('backup: the nightly start command runs as postgres, writes into a root-owned volume, and the restore command from DEPLOY.md works the same way', async () => {
    build('nyx-test-backup', 'railway/backup.Dockerfile');
    const db = await createTestDb(); dbs.push(db);
    const vol = rootDir();
    const env = { NYX_BACKUP_DATABASE_URL: `${ADMIN_BASE}/${db.name}`, NYX_BACKUP_KEY: 'k'.repeat(40), NYX_BACKUP_DIR: '/backups' };
    const r = run('nyx-test-backup', 'backup', env, ['-v', `${vol}:/backups`]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/"msg":"written"/);
    const file = readdirSyncSudo(vol).find((f) => f.endsWith('.dump.enc'))!;
    expect(file).toBeTruthy();
    expect(owner(join(vol, file))).not.toBe(0); // written by the unprivileged user
    // The drill's command, from DEPLOY.md, with the entrypoint in front:
    const drill = /start command to `([^`]*restore\.mjs)`/.exec(readFileSync(`${ROOT}DEPLOY.md`, 'utf8'))![1].split(' ');
    const target = `nyx_t_restored_${Math.random().toString(16).slice(2, 10)}`;
    const rr = sudoDocker(['run', '--rm', '--network', 'host', '-v', `${vol}:/backups:ro`, '-e', `NYX_RESTORE_ADMIN_URL=${ADMIN_BASE}/${target}`, '-e', 'NYX_BACKUP_KEY=' + 'k'.repeat(40), '-e', `NYX_APP_PASSWORD=${APP_PASSWORD}`, '-e', `NYX_RESTORE_FILE=/backups/${file}`, '--entrypoint', drill[0], 'nyx-test-backup', ...drill.slice(1)]);
    try { expect(rr.status, rr.stdout + rr.stderr).toBe(0); expect(rr.stdout).toMatch(/"msg":"restored"/); }
    finally { const x = sudoDocker(['run', '--rm', '--network', 'host', '--entrypoint', 'psql', '-e', 'PGPASSWORD=' + new URL(ADMIN_BASE).password, 'nyx-test-backup', `${ADMIN_BASE}/postgres`, '-c', `drop database if exists ${target} with (force)`]); void x; }
  }, 240_000);

  it('the services refuse to run as root, whatever starts them (embed, rerank, backup, restore)', () => {
    build('nyx-test-embed', 'railway/embed.Dockerfile'); build('nyx-test-rerank', 'railway/rerank.Dockerfile'); build('nyx-test-backup', 'railway/backup.Dockerfile');
    const cases: [string, string, string[]][] = [['nyx-test-embed', '/app/entrypoint.sh', ['text-embeddings-router']], ['nyx-test-rerank', '/app/entrypoint.sh', ['text-embeddings-router']], ['nyx-test-backup', 'node', ['/app/railway/backup/backup.mjs']], ['nyx-test-backup', 'node', ['/app/railway/backup/restore.mjs']]];
    for (const [image, bin, args] of cases) {
      const name = `nyx-test-root-${Math.random().toString(16).slice(2, 10)}`;
      containers.push(name);
      const r = sudoDocker(['run', '--rm', '--name', name, '--user', '0:0', '-e', 'NYX_MODEL_KEY=' + 'k'.repeat(40), '--entrypoint', bin, image, ...args]);
      sudoDocker(['rm', '-f', name]); // a root run that did not refuse would still be serving
      expect(r.status, `${image} ${args[0]} (null means it did not stop within 30 s: it ran as root)`).toBe(1);
      expect(r.stderr, args[0]).toMatch(/refusing to run as root/);
    }
  });

  it('embed and rerank refuse a key with a quote, a backslash, a tab, a newline (also at the end), a space or a non-ASCII letter, and nothing of the key is printed', () => {
    build('nyx-test-embed', 'railway/embed.Dockerfile');
    for (const bad of ['"', '\\', '\t', '\n', ' ', 'é', '|', ')']) {
      for (const key of [`keyfragmentAAAAAAAAAA${bad}keyfragmentBBBBBBBBBB`, `keyfragmentAAAAAAAAAAkeyfragmentBBBBBBBBBB${bad}`]) {
        const r = sudoDocker(['run', '--rm', '-e', `NYX_MODEL_KEY=${key}`, '--entrypoint', '/app/entrypoint.sh', 'nyx-test-embed', 'text-embeddings-router']);
        expect(r.status, JSON.stringify(key)).toBe(1);
        expect(r.stderr, JSON.stringify(key)).toMatch(/NYX_MODEL_KEY may only hold letters, digits and/);
        expect(r.stdout + r.stderr, JSON.stringify(key)).not.toMatch(/keyfragment/);
      }
    }
  });

  it('the log filter also hides the whole api_key field, whatever it holds (a stand-in that prints one)', () => {
    build('nyx-test-embed', 'railway/embed.Dockerfile');
    const r = sudoDocker(['run', '--rm', '-e', `NYX_MODEL_KEY=${'k'.repeat(40)}`, '--entrypoint', '/app/entrypoint.sh', 'nyx-test-embed', 'sh', '-c', 'echo "Args { api_key: Some(\\"other-secret-value\\"), port: 80 }"', 'x']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('api_key: Some([key hidden])');
    expect(r.stdout).not.toContain('other-secret-value');
  });

  it('embed and rerank refuse to start without a key of 32 bytes (nothing is served unprotected)', () => {
    build('nyx-test-embed', 'railway/embed.Dockerfile');
    for (const env of [[], ['-e', 'NYX_MODEL_KEY=short'], ['-e', 'NYX_MODEL_KEY=' + 'k'.repeat(31)]]) {
      const r = sudoDocker(['run', '--rm', ...env, '--entrypoint', '/app/entrypoint.sh', 'nyx-test-embed', 'text-embeddings-router']);
      expect(r.status, env.join(' ')).toBe(1);
      expect(r.stderr).toMatch(/NYX_MODEL_KEY must be set to at least 32 bytes/);
    }
  });

  it('the backup entrypoint refuses a folder that is the root or a system path, and a relative one, before changing any owner', () => {
    build('nyx-test-backup', 'railway/backup.Dockerfile');
    for (const bad of ['/', '/etc', '//etc', '/usr/local', '/app', 'relative/dir', '/backups/../../etc', '/data/models']) {
      const r = sudoDocker(['run', '--rm', '-e', `NYX_BACKUP_DIR=${bad}`, '--entrypoint', '/app/railway/backup/entrypoint.sh', 'nyx-test-backup', 'true']);
      expect(r.status, `NYX_BACKUP_DIR=${bad}`).toBe(1);
      expect(r.stderr, `NYX_BACKUP_DIR=${bad}`).toMatch(/refusing/);
    }
  });

  it('web and edge: their start commands run as non-root and answer /healthz', async () => {
    build('nyx-test-web', 'railway/web.Dockerfile', '--build-arg', 'NYX_PUBLIC_URL=https://nyx.example.com');
    build('nyx-test-edge', 'edge/Dockerfile');
    const wp = await free(); const ep = await free();
    const web = await serve('nyx-test-web', 'web', { NYX_PUBLIC_URL: 'https://nyx.example.com', NYX_CORE_URL: 'http://127.0.0.1:1', HOST: '127.0.0.1', PORT: String(wp) }, wp);
    expect(web.uid).toBe(1000);
    const edge = await serve('nyx-test-edge', 'edge', { PORT: String(ep) }, ep);
    expect(edge.uid).toBe(65532);
  }, 300_000);

  it('core, migrate and admin: the core serves as non-root with its start command; migrate and admin run theirs to completion', async () => {
    build('nyx-test-core', 'Dockerfile');
    const db = await createTestDb(); dbs.push(db);
    const port = await free();
    const core = await serve('nyx-test-core', 'core', { NYX_DATABASE_URL: db.appUrl, NYX_PORT: String(port), NYX_PUBLIC_URL: 'https://nyx.example.com', NYX_JWT_KEYS: `k1:${'a'.repeat(43)}`, NYX_COOKIE_KEY: 'b'.repeat(43), NYX_EDGE_KEY: 'e'.repeat(40) }, port);
    expect(core.uid).toBe(1000);
    const mig = run('nyx-test-core', 'migrate', { NYX_ADMIN_URL: `${ADMIN_BASE}/${db.name}`, NYX_APP_PASSWORD: APP_PASSWORD });
    expect(mig.status, mig.stderr).toBe(0);
    expect(mig.stdout).toMatch(/migrations up to date/);
    const [bin, ...args] = startCommand('admin');
    const adm = sudoDocker(['run', '--rm', '--network', 'host', '-e', `NYX_ADMIN_URL=${ADMIN_BASE}/${db.name}`, '-e', 'NYX_PUBLIC_URL=https://nyx.example.com', '--entrypoint', bin, 'nyx-test-core', ...args, 'add-user', 'gil', 'Gil']);
    expect(adm.status, adm.stderr).toBe(0);
    expect(docker('inspect', '-f', '{{.Config.User}}', 'nyx-test-core').trim()).toBe('node');
  }, 240_000);
});

function readdirSyncSudo(dir: string): string[] { return execFileSync('sudo', ['-n', 'ls', dir], { encoding: 'utf8' }).split('\n').filter(Boolean); }
