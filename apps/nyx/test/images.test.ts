import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');
const DOCKERFILES = ['Dockerfile', 'edge/Dockerfile', 'railway/web.Dockerfile', 'railway/embed.Dockerfile', 'railway/rerank.Dockerfile', 'railway/backup.Dockerfile'];

describe('Dockerfiles (static)', () => {
  // backup starts as root for one reason only: a volume is mounted root-owned. Their entrypoint makes the directory writable and then drops to a user.
  const DROPS: Record<string, RegExp> = { 'railway/backup.Dockerfile': /exec gosu postgres/ };
  const ENTRY: Record<string, string> = { 'railway/backup.Dockerfile': 'railway/backup/entrypoint.sh' };
  it('every image runs as a user that is not root: a USER line, or an entrypoint that drops privileges before it execs the service', () => {
    for (const f of DOCKERFILES) {
      const users = [...read(f).matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
      if (DROPS[f]) {
        expect(users, f).toEqual([]);
        expect(read(f), f).toContain(`ENTRYPOINT ["/app/${ENTRY[f].replace(/^model\//, '')}"]`);
        expect(read(ENTRY[f]), f).toMatch(DROPS[f]);
        expect(read(ENTRY[f]), f).not.toMatch(/exec "\$@"\s*fi/); // the root branch never execs the service directly
        continue;
      }
      expect(users.length, f).toBeGreaterThan(0);
      expect(users[users.length - 1], f).not.toMatch(/^(root|0)(:|$)/);
    }
  });
  it('the core image removes the dev shortcuts and copies nothing from tests, scripts, the web app or the dev edge', () => {
    const d = read('Dockerfile');
    expect(d).not.toMatch(/\bRUN rm\b/); // removing in a later step would leave the files in the COPY layer
    expect(read('.dockerignore')).toMatch(/^src\/dev-routes\.ts$/m);
    expect(read('.dockerignore')).toMatch(/^src\/auth\.ts$/m);
    for (const bad of ['COPY test', 'COPY scripts', 'COPY web', 'edge/dev', 'Caddyfile.dev', 'stub-web']) expect(d).not.toContain(bad);
    expect(d).toMatch(/^ENV NODE_ENV=production$/m);
  });
});

describe('the Railway-shaped stack file', () => {
  const compose = read('docker-compose.railway.yml');
  it('only the edge publishes a port; the private network has no route out', () => {
    expect(compose.match(/^\s+ports:/gm)?.length).toBe(1);
    const edge = compose.slice(compose.indexOf('\n  edge:'), compose.indexOf('\n  backup:'));
    expect(edge).toMatch(/ports: \["127\.0\.0\.1:43960:8080"\]/);
    expect(compose).toMatch(/private:\n\s+internal: true/);
  });
  it('only the migrate service holds the admin database address; the app services hold the nyx_app login', () => {
    const block = (n: string) => { const i = compose.indexOf(`\n  ${n}:`); return compose.slice(i, compose.indexOf('\n\n', i)); };
    expect(block('migrate')).toContain('NYX_ADMIN_URL');
    for (const s of ['core', 'web', 'edge', 'embed', 'rerank']) expect(block(s), s).not.toMatch(/nyx_admin|NYX_ADMIN/);
    expect(block('core')).toContain('nyx_app:');
  });
});

// Built images. Skipped (and said so) where Docker is not reachable.
const docker = (...a: string[]) => execFileSync('sudo', ['-n', 'docker', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 50 << 20 });
let dockerOk = false;
try { docker('info', '--format', '{{.ServerVersion}}'); dockerOk = true; } catch { /* no docker */ }
