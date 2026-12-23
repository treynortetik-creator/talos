import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');
const DOCKERFILES = ['Dockerfile', 'edge/Dockerfile', 'railway/web.Dockerfile', 'railway/embed.Dockerfile', 'railway/rerank.Dockerfile', 'railway/backup.Dockerfile'];

describe('Dockerfiles (static)', () => {
  it('every FROM names its base by digest (a stage reference is not a base)', () => {
    for (const f of DOCKERFILES) {
      const stages = new Set<string>();
      const args = new Map([...read(f).matchAll(/^ARG\s+(\w+)=(\S+)$/gm)].map((a) => [a[1], a[2]])); // an ARG before the first FROM may name the base: its DEFAULT must be a digest
      for (const line of read(f).split('\n')) {
        const m = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
        if (!m) continue;
        const base = m[1].replace(/^\$\{(\w+)\}$/, (_x, n) => args.get(n) ?? m[1]);
        if (!stages.has(m[1])) expect(base, `${f}: ${line}`).toMatch(/@sha256:[0-9a-f]{64}$/);
        if (m[2]) stages.add(m[2]);
      }
    }
  });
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

describe.skipIf(!dockerOk)('built images', { timeout: 300_000 }, () => {
  const build = (tag: string, file: string, ...extra: string[]) => docker('build', '-q', '-f', file, '-t', tag, ...extra, ROOT);
  const sh = (img: string, cmd: string, env: string[] = []) => { try { return { out: docker('run', '--rm', ...env.flatMap((e) => ['-e', e]), '--entrypoint', 'sh', img, '-c', cmd), code: 0 }; } catch (e: any) { return { out: String(e.stdout ?? '') + String(e.stderr ?? ''), code: e.status as number }; } };

  /** Every layer of an image, extracted: [name -> file names, concatenated text of files]. */
  function layers(tag: string): { names: string[]; text: string } {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-layers-'));
    try {
      const tar = join(dir, 'image.tar');
      execFileSync('sudo', ['-n', 'sh', '-c', `docker save ${tag} -o ${tar} && chmod 644 ${tar}`]);
      const outer = join(dir, 'outer'); mkdirSync(outer);
      execFileSync('tar', ['-xf', tar, '-C', outer]);
      const names: string[] = []; let text = '';
      const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
      for (const f of walk(outer)) {
        let list = '';
        try { list = execFileSync('tar', ['-tf', f], { encoding: 'utf8', maxBuffer: 200 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { continue; } // not a layer
        names.push(...list.split('\n').filter(Boolean));
        const x = join(dir, `x${names.length}`); mkdirSync(x);
        execFileSync('tar', ['-xf', f, '-C', x, '--exclude=app/node_modules', '--exclude=usr', '--exclude=lib', '--exclude=var', '--exclude=etc', '--exclude=bin', '--exclude=sbin', '--exclude=opt', '--exclude=root'], { stdio: 'ignore' });
        for (const g of walk(x)) { try { text += readFileSync(g, 'utf8').slice(0, 2_000_000); } catch { /* binary or unreadable */ } }
      }
      return { names, text };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('core: the dev files are in no layer at all (every layer extracted), nor any text of the dev routes', () => {
    build('nyx-test-core', 'Dockerfile');
    const { names, text } = layers('nyx-test-core');
    expect(names.length).toBeGreaterThan(50);
    expect(names.some((n) => /(^|\/)src\/server\.ts$/.test(n))).toBe(true); // the scan does see the app
    expect(names.filter((n) => /dev-routes|(^|\/)src\/auth\.ts$|\.wh\./.test(n)), 'a dev file or a whiteout of one sits in a layer').toEqual([]);
    expect(text).not.toMatch(/\/auth\/dev|\/dev\/token|stub-web|DevTokenAuth class/);
    expect(names.some((n) => /(^|\/)src\/admin-cli\.ts$/.test(n))).toBe(true);
  });

  it('core: not root, production by default; NYX_DEV=1 is refused', () => {
    build('nyx-test-core', 'Dockerfile');
    expect(sh('nyx-test-core', 'grep -rlE "/auth/dev|/dev/token|stub-web" src migrations data || echo none').out.trim()).toBe('none');
    expect(sh('nyx-test-core', 'id -un; echo $NODE_ENV').out.trim().split('\n')).toEqual(['node', 'production']);
    expect(sh('nyx-test-core', 'ls /app').out.split('\n')).not.toEqual(expect.arrayContaining(['test', 'scripts', 'web', 'edge']));
    const r = sh('nyx-test-core', 'node src/server.ts', ['NYX_DEV=1', 'NYX_DATABASE_URL=postgres://x:y@127.0.0.1:1/z', 'NYX_PUBLIC_URL=https://nyx.example.com']);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/NYX_DEV=1 is refused when NODE_ENV=production/);
  });
  it('web: the build needs the public address; the image has no test or mock files and runs as non-root', () => {
    let failed = '';
    try { docker('build', '-q', '-f', 'railway/web.Dockerfile', '-t', 'nyx-test-web-nobuild', ROOT); } catch (e: any) { failed = String(e.stderr); }
    expect(failed).toMatch(/NYX_PUBLIC_URL is required/);
    build('nyx-test-web', 'railway/web.Dockerfile', '--build-arg', 'NYX_PUBLIC_URL=https://nyx.example.com');
    expect(sh('nyx-test-web', 'id -un; ls /app; find / -xdev \\( -name "stub-web*" -o -path "*/test/mock*" \\) 2>/dev/null | head -3').out.trim().split('\n').slice(0, 1)).toEqual(['node']);
    expect(sh('nyx-test-web', 'find /app -name "stub-web*" -o -path "*/test/mock*" | head -3; echo end').out.trim()).toBe('end');
  });
});
