import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RAILWAY, railwaySettings } from './railway-settings.ts';
import { EDGE_ROUTES_HASH } from '../src/edge.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const read = (p: string) => readFileSync(`${ROOT}${p}`, 'utf8');
const DOCKERFILES = ['Dockerfile', 'edge/Dockerfile', 'railway/web.Dockerfile', 'railway/embed.Dockerfile', 'railway/rerank.Dockerfile', 'railway/backup.Dockerfile'];
const SERVICES: Record<string, { file: string; health: boolean; path?: string }> = { core: { file: 'Dockerfile', health: true, path: '/healthz/live' }, web: { file: 'railway/web.Dockerfile', health: true }, edge: { file: 'edge/Dockerfile', health: true },
  embed: { file: 'railway/embed.Dockerfile', health: true, path: '/health' }, rerank: { file: 'railway/rerank.Dockerfile', health: true, path: '/health' }, migrate: { file: 'Dockerfile', health: false }, admin: { file: 'Dockerfile', health: false }, backup: { file: 'railway/backup.Dockerfile', health: false } };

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
  it('embed, rerank and backup need no RAILWAY_RUN_UID and the compose stack runs backup as the image does (no user: 0:0)', () => {
    expect(read('docker-compose.railway.yml')).not.toMatch(/user:\s*"?0/);
    expect(read('DEPLOY.md')).not.toMatch(/RAILWAY_RUN_UID=0/);
  });
  it('the core image removes the dev shortcuts and copies nothing from tests, scripts, the web app or the dev edge', () => {
    const d = read('Dockerfile');
    expect(d).not.toMatch(/\bRUN rm\b/); // removing in a later step would leave the files in the COPY layer
    expect(read('.dockerignore')).toMatch(/^src\/dev-routes\.ts$/m);
    expect(read('.dockerignore')).toMatch(/^src\/auth\.ts$/m);
    for (const bad of ['COPY test', 'COPY scripts', 'COPY web', 'edge/dev', 'Caddyfile.dev', 'stub-web']) expect(d).not.toContain(bad);
    expect(d).toMatch(/^ENV NODE_ENV=production$/m);
  });
  it('the edge image carries the production Caddyfile only', () => {
    const d = read('edge/Dockerfile');
    expect(d).not.toMatch(/Caddyfile\.dev|edge\/dev|stub-web/);
    expect(d).toMatch(/COPY edge\/Caddyfile edge\/routes\.caddy \/etc\/caddy\//);
  });
  it('the web image needs the public address at BUILD and refuses to build without it', () => {
    const d = read('railway/web.Dockerfile');
    expect(d).toMatch(/^ARG NYX_PUBLIC_URL$/m);
    expect(d).toMatch(/test -n "\$NYX_PUBLIC_URL"/);
    expect(d).not.toMatch(/COPY web\/test|stub|mock/);
  });
  // The two TEI images: pinned, weights baked in, a USER line, an entrypoint that refuses root and takes the key. models/env.example holds the pins the owner chose.
  const envPins = Object.fromEntries(read('models/env.example').split('\n').filter((l) => /^[A-Z0-9_]+=\S+/.test(l)).map((l) => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]));
  for (const [role, model, rev, sha] of [['embed', 'NYX_EMBED_MODEL', 'NYX_EMBED_REVISION', 'NYX_EMBED_WEIGHTS_SHA256'], ['rerank', 'NYX_RERANK_MODEL', 'NYX_RERANK_REVISION', 'NYX_RERANK_WEIGHTS_SHA256']] as const) {
    it(`the ${role} image: TEI by digest, the model, revision and weights hash pinned (equal to models/env.example), baked in at build, never fetched at start`, () => {
      const d = read(`railway/${role}.Dockerfile`);
      expect(d).toContain(`ARG TEI_IMAGE=${envPins.NYX_TEI_IMAGE}`);
      // both stages (the one that downloads and the one that serves) name the same model and revision
      expect([...d.matchAll(/\bMODEL_ID=(\S+)/g)].map((m) => m[1])).toEqual([envPins[model], envPins[model]]);
      expect([...d.matchAll(/\bREVISION=(\S+)/g)].map((m) => m[1])).toEqual([envPins[rev], envPins[rev]]);
      expect(envPins[rev]).toMatch(/^[0-9a-f]{40}$/);
      expect(d).toContain(`WEIGHTS_SHA256=${envPins[sha]}`);
      expect(envPins[sha]).toMatch(/^[0-9a-f]{64}$/);
      expect(d).toMatch(/RUN \/fetch-weights\.sh/);
      expect(d).toMatch(/COPY --from=weights \/models \/models/);
      expect(d).toMatch(/HUGGINGFACE_HUB_CACHE=\/models/);
      expect(read('railway/tei/entrypoint.sh')).toMatch(/export HF_HUB_OFFLINE=1/);
      expect(d).toMatch(/^ENTRYPOINT \["\/app\/entrypoint\.sh"\]$/m);
      expect(d).toMatch(/AUTO_TRUNCATE=true/);
    });
  }
  it('the TEI entrypoint refuses root and a short key, and puts the key into TEI\'s API_KEY', () => {
    const e = read('railway/tei/entrypoint.sh');
    expect(e).toMatch(/id -u.*= 0.*refusing to run as root/);
    expect(e).toMatch(/-lt 32/);
    expect(e).toMatch(/export API_KEY="\$key"/);
  });
  it('models/docker-compose.yml, railway/ and models/env.example name the same pinned image', () => {
    expect(read('models/docker-compose.yml')).toContain('NYX_EMBED_REVISION:-' + envPins.NYX_EMBED_REVISION);
    expect(read('models/docker-compose.yml')).toContain('NYX_RERANK_REVISION:-' + envPins.NYX_RERANK_REVISION);
  });
});

describe('the Railway settings in DEPLOY.md (one row per service)', () => {
  for (const [name, spec] of Object.entries(SERVICES)) {
    it(`${name}: build, start command, restart policy${spec.health ? ', healthcheck' : ''}`, () => {
      const j = railwaySettings(name);
      expect(j.dockerfilePath).toBe(spec.file);
      expect(existsSync(`${ROOT}${j.dockerfilePath}`)).toBe(true);
      expect(j.startCommand).toMatch(/\S/);
      if (spec.health) { expect(j.healthcheckPath).toBe(spec.path ?? '/healthz'); expect(j.healthcheckTimeout).toBeGreaterThan(0); } else { expect(j.healthcheckPath).toBeUndefined(); expect(j.healthcheckTimeout).toBeUndefined(); }
      if (j.restartPolicy === 'on failure') expect(j.maxRetries).toBeGreaterThan(0); else expect(j.maxRetries).toBeUndefined();
    });
  }
  it('the migrate service never restarts, and the backup service is a cron job that does not either', () => {
    expect(railwaySettings('migrate').restartPolicy).toBe('never');
    const b = railwaySettings('backup');
    expect(b.cron).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
    expect(b.restartPolicy).toBe('never');
  });
  it('no setting to type into the dashboard names a host, an address or a secret', () => {
    for (const [name, j] of Object.entries(RAILWAY)) expect(Object.values(j).join(' '), name).not.toMatch(/https?:\/\/|@|password|secret/i);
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
  it('the web app gets NYX_DRAFT_SECRET (32+ bytes) in the stack, and DEPLOY.md names it in the generation list, the web step, the variable table and the checklist', () => {
    expect(compose).toMatch(/NYX_DRAFT_SECRET: \$\{NYX_DRAFT_SECRET:-[^}]{32,}\}/);
    const d = read('DEPLOY.md');
    expect(d.match(/NYX_DRAFT_SECRET/g)!.length).toBeGreaterThanOrEqual(4);
    expect(d).toMatch(/openssl rand -base64 48/);
    expect(d).toMatch(/\| `web` \|[^\n]*NYX_DRAFT_SECRET[^\n]*rotate it only knowing that open drafts are lost/);
    expect(d).toMatch(/- \[ \] `NYX_DRAFT_SECRET`[^\n]*survives redeploys[^\n]*never be rotated casually/);
  });
  it('the pgvector image is pinned by digest', () => {
    expect(compose).toMatch(/pgvector\/pgvector:pg16@sha256:[0-9a-f]{64}/);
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

  for (const role of ['embed', 'rerank']) {
    it(`${role}: runs as an unprivileged user, the weights are baked in (readable, no volume needed) and the container needs no write access to them`, () => {
      build(`nyx-test-${role}`, `railway/${role}.Dockerfile`);
      const r = docker('run', '--rm', '--entrypoint', 'sh', `nyx-test-${role}`, '-c', 'id -un; id -u; ls /models | sort | tr "\\n" " "; echo; find /models -name model.onnx -follow | wc -l; test -w /models || echo readonly');
      const lines = r.trim().split('\n');
      expect(lines[0]).toBe('tei');
      expect(Number(lines[1])).toBeGreaterThan(0);
      expect(lines[2]).toMatch(/models--/);
      expect(lines[3]).toBe('1'); // exactly one onnx/model.onnx, the file whose hash the build checked
      expect(lines[4]).toBe('readonly');
    });
  }

  it('backup: starts as root only to fix the volume, then everything runs as postgres', () => {
    build('nyx-test-backup', 'railway/backup.Dockerfile');
    const r = docker('run', '--rm', '-e', 'NYX_BACKUP_DIR=/backups', 'nyx-test-backup', 'sh', '-c', 'id -un; touch /backups/probe && echo wrote; ls -ld /backups | cut -d" " -f3');
    expect(r.trim().split('\n')).toEqual(['postgres', 'wrote', 'postgres']);
  });

  it('backup: a read-only mount (restore reads the files from one) does not stop the entrypoint', () => {
    build('nyx-test-backup', 'railway/backup.Dockerfile');
    const dir = mkdtempSync(join(tmpdir(), 'nyx-ro-'));
    execFileSync('sudo', ['-n', 'sh', '-c', `chmod 755 ${dir} && echo hi > ${dir}/f && chmod 644 ${dir}/f`]);
    const r = docker('run', '--rm', '-v', `${dir}:/backups:ro`, '-e', 'NYX_BACKUP_DIR=/backups', 'nyx-test-backup', 'sh', '-c', 'id -un; cat /backups/f');
    expect(r.trim().split('\n')).toEqual(['postgres', 'hi']);
    rmSync(dir, { recursive: true, force: true });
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
  it('edge: only the production config, not root, and the config validates as that user', () => {
    build('nyx-test-edge', 'edge/Dockerfile');
    expect(sh('nyx-test-edge', 'ls /etc/caddy').out.trim().split('\n').sort()).toEqual(['Caddyfile', 'routes.caddy', 'routes.sha256']);
    // the build wrote the hash of the routes.caddy it copied in, and the running edge reports it (the core's EDGE_ROUTES_HASH, src/edge.ts)
    expect(sh('nyx-test-edge', 'cat /etc/caddy/routes.sha256').out).toBe(EDGE_ROUTES_HASH);
    const h = sh('nyx-test-edge', '(caddy-nonroot run --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 &); for i in $(seq 50); do wget -qO- http://127.0.0.1:8080/healthz && exit 0; sleep 0.2; done; exit 1', ['PORT=8080']);
    expect(h.out).toBe(`{"ok":true,"edge":{"upload_max":209715200,"routes_hash":"${EDGE_ROUTES_HASH}"}}`);
    expect(sh('nyx-test-edge', 'id -u').out.trim()).toBe('65532');
    const v = sh('nyx-test-edge', 'caddy-nonroot validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -1', ['PORT=8080']);
    expect(v.out).toMatch(/Valid configuration/);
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
