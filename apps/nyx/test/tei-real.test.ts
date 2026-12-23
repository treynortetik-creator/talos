import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_EMBED_MODEL, DEFAULT_RERANK_MODEL, teiModelApi } from '../src/semantic.ts';
import { railwaySettings } from './railway-settings.ts';

// The real thing: the two TEI images built from railway/embed.Dockerfile and railway/rerank.Dockerfile, started the way their start command starts them,
// with the real models. These check the request and response shapes the core relies on, the key, and the distances the default match limit rests on.
// Skipped (and said so) where Docker is not reachable. The first run builds both images (a download of about 0.5 GB), later runs reuse them.
const ROOT = new URL('..', import.meta.url).pathname;
const KEY = 'k'.repeat(40);
const sudoDocker = (args: string[], timeout = 60_000) => spawnSync('sudo', ['-n', 'docker', ...args], { encoding: 'utf8', maxBuffer: 50 << 20, timeout, killSignal: 'SIGKILL' });
const docker = (args: string[], timeout?: number) => { const r = sudoDocker(args, timeout); if (r.status !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${r.stderr}`); return r.stdout.trim(); };
let dockerOk = false;
try { docker(['info', '--format', '{{.ServerVersion}}']); dockerOk = true; } catch { /* no docker */ }

const containers: string[] = [];
afterAll(() => { for (const c of containers) sudoDocker(['rm', '-f', c]); });

async function start(role: 'embed' | 'rerank'): Promise<string> {
  docker(['build', '-q', '-f', `railway/${role}.Dockerfile`, '-t', `nyx-test-${role}`, ROOT], 900_000);
  const [bin, ...args] = railwaySettings(role).startCommand.split(' ');
  const id = docker(['run', '-d', '--cpus', '2', '-p', '127.0.0.1::8080', '-e', `NYX_MODEL_KEY=${KEY}`, '--entrypoint', bin, `nyx-test-${role}`, ...args]);
  containers.push(id);
  const port = docker(['port', id, '8080/tcp']).split('\n')[0].split(':').pop()!;
  const base = `http://127.0.0.1:${port}`;
  const end = Date.now() + 120_000;
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) return base; } catch { /* not yet */ }
    if (Date.now() > end || docker(['inspect', '-f', '{{.State.Running}}', id]) !== 'true') throw new Error(`${role} did not become healthy: ${sudoDocker(['logs', id]).stderr}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
const post = (base: string, path: string, body: unknown, auth: string | null = `Bearer ${KEY}`) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });

describe.skipIf(!dockerOk)('the real TEI images', { timeout: 900_000 }, () => {
  let embed = ''; let rerank = '';
  beforeAll(async () => { embed = await start('embed'); rerank = await start('rerank'); }, 1_800_000);

  it('a call without the key, or with a wrong or truncated key, is refused by the real image; /health stays open for the platform\'s healthcheck', async () => {
    for (const [base, path, body] of [[embed, '/embed', { inputs: ['a'] }], [rerank, '/rerank', { query: 'q', texts: ['a'] }]] as const) {
      expect((await post(base, path, body, null)).status, `${path} no key`).toBe(401);
      expect((await post(base, path, body, `Bearer ${KEY}x`)).status, `${path} wrong key`).toBe(401);
      expect((await post(base, path, body, `Bearer ${KEY.slice(0, -1)}`)).status, `${path} short key`).toBe(401);
      expect((await post(base, path, body, KEY)).status, `${path} no scheme`).toBe(401);
      expect((await post(base, path, body)).status, `${path} right key`).toBe(200);
      expect((await fetch(`${base}/info`)).status, '/info no key').toBe(401);
      expect((await fetch(`${base}/health`)).status).toBe(200);
    }
  });

  it('the core\'s client works against both services: the ids are the pinned models, vectors are 768 numbers, scores come back in the order of the texts', async () => {
    const api = teiModelApi({ embedUrl: embed, rerankUrl: rerank, key: KEY });
    const info = await api.info(5000);
    expect(info).toEqual({ model: `${DEFAULT_EMBED_MODEL}@a5beb1e3e68b`, dim: 768 }); // the id and the first 12 characters of the pinned revision
    const e = await api.embed(['clay', 'tax'], 5000);
    expect(e.vectors.length).toBe(2);
    expect(e.vectors[0].length).toBe(768);
    const docs = ['Quarterly tax calendar: invoice dates and finance deadlines.', 'Glaze recipes: clay bodies and kiln schedules for the studio.', 'Interview steps for recruiting engineers.'];
    const s = await api.rerank('how do I fire pottery?', docs, 5000);
    expect(s.length).toBe(3);
    expect(s[1]).toBeGreaterThan(s[0]);
    expect(s[1]).toBeGreaterThan(s[2]);
    const info2 = await (await fetch(`${rerank}/info`, { headers: { authorization: `Bearer ${KEY}` } })).json();
    expect(info2.model_id).toBe(DEFAULT_RERANK_MODEL);
  });
});
