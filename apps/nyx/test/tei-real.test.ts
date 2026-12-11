import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_EMBED_MODEL, DEFAULT_MAX_DISTANCE, DEFAULT_RERANK_MODEL, EMBED_DIM, teiModelApi } from '../src/semantic.ts';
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
const dist = (a: number[], b: number[]) => 1 - a.reduce((s, x, i) => s + x * b[i], 0);

describe.skipIf(!dockerOk)('the real TEI images', { timeout: 900_000 }, () => {
  let embed = ''; let rerank = '';
  beforeAll(async () => { embed = await start('embed'); rerank = await start('rerank'); }, 1_800_000);

  it('embed: POST /embed {inputs, truncate} answers number[][], one 768-number vector per text; an over-long text is cut, not refused', async () => {
    const long = Array.from({ length: 3000 }, (_x, i) => `word${i}`).join(' ');
    const r = await post(embed, '/embed', { inputs: ['clay glaze', 'tax invoice', long], truncate: true });
    expect(r.status).toBe(200);
    const v = await r.json();
    expect(Array.isArray(v) && v.length === 3).toBe(true);
    for (const x of v) { expect(x.length).toBe(EMBED_DIM); expect(x.every((n: unknown) => typeof n === 'number')).toBe(true); }
    expect(Math.hypot(...v[0])).toBeCloseTo(1, 3); // normalized, so a dot product is a cosine
  });

  it('rerank: POST /rerank {query, texts, truncate} answers [{index, score}], best first; the embed service is not a re-ranker', async () => {
    const texts = ['Quarterly tax calendar: invoice dates and finance deadlines.', 'Glaze recipes: clay bodies and kiln schedules for the studio.', 'Interview steps for recruiting engineers.'];
    const r = await post(rerank, '/rerank', { query: 'how do I fire pottery?', texts, truncate: true });
    expect(r.status).toBe(200);
    const list = await r.json();
    expect(list.length).toBe(3);
    for (const e of list) { expect(Number.isInteger(e.index)).toBe(true); expect(typeof e.score).toBe('number'); }
    expect(list[0].index).toBe(1);
    expect(list.map((e: any) => e.score)).toEqual([...list.map((e: any) => e.score)].sort((a: number, b: number) => b - a));
    expect((await post(embed, '/rerank', { query: 'q', texts: ['a'], truncate: true })).status).toBe(424);
  });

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

  it('a client with the wrong key is refused with the status only; a client that expects another model than the service runs refuses it', async () => {
    await expect(teiModelApi({ embedUrl: embed, rerankUrl: rerank, key: 'x'.repeat(40) }).embed(['a'], 5000)).rejects.toThrow(/^model service answered 401$/);
    await expect(teiModelApi({ embedUrl: embed, rerankUrl: rerank, key: KEY, embedModel: 'example/other' }).embed(['a'], 5000)).rejects.toThrow(/another model/);
    await expect(teiModelApi({ embedUrl: embed, rerankUrl: rerank, key: KEY, rerankModel: 'example/other' }).rerank('q', ['a'], 5000)).rejects.toThrow(/another model/);
  });

  it('the real reranker is slower than a tight budget on 25 long candidates: the client gives up at the limit it was given, and answers when given enough', async () => {
    const api = teiModelApi({ embedUrl: embed, rerankUrl: rerank, key: KEY });
    const prose = Array.from({ length: 180 }, (_x, i) => `pottery${i % 7} kiln clay glaze firing`).join(' ');
    const docs = Array.from({ length: 25 }, (_x, i) => `${i} ${prose}`);
    await api.rerank('warm up', docs.slice(0, 2), 10_000); // the /info check is cached after this
    const t0 = Date.now();
    await expect(api.rerank('how do I fire pottery?', docs, 60)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(600);
    const s = await api.rerank('how do I fire pottery?', docs, 20_000);
    expect(s.length).toBe(25);
  });

  it('the default match limit is 0.55, and pages of 80 to 110 words that are about a question land inside it (it does not keep unrelated pages out: the reranker orders what passes)', async () => {
    expect(DEFAULT_MAX_DISTANCE).toBe(0.55);
    const api = teiModelApi({ embedUrl: embed, rerankUrl: rerank, key: KEY });
    const pages = [
      'Expenses\n\n\nSubmit receipts within thirty days of the purchase through the finance form. Meals while travelling are repaid up to a daily limit, hotels up to a nightly limit, and flights are booked through the company travel desk. Anything above a hundred and fifty euros needs approval from your team lead before you buy it. Reimbursements are paid with the next payroll run, and questions about a rejected claim go to the finance inbox, never to your lead.',
      'On-call\n\n\nThe on-call engineer carries the pager for one week at a time and rotates every Monday morning. When the site goes down at night the pager wakes that person, who acknowledges within fifteen minutes, starts the incident document and calls in a second engineer if the outage lasts longer than an hour. After the incident the engineer writes a short review within three working days and files follow-up tasks in the tracker.',
      'Kiln firing\n\n\nLoad the kiln with the thickest pieces on the lower shelves and keep every piece a hand width from the elements. Bisque firing runs slowly to a low cone, glaze firing goes higher and is held for twenty minutes at peak temperature. Never open the lid until the kiln has cooled below two hundred degrees, and write the schedule, the cone and the date in the logbook beside the door.',
    ];
    const p = (await api.embed(pages, 20_000)).vectors;
    const q = async (t: string) => (await api.embed([t], 10_000)).vectors[0];
    expect(dist(await q('how do I get my travel costs paid back?'), p[0])).toBeLessThan(DEFAULT_MAX_DISTANCE);
    expect(dist(await q('who gets woken up when the site goes down at night'), p[1])).toBeLessThan(DEFAULT_MAX_DISTANCE);
    expect(dist(await q('ceramics'), p[2])).toBeLessThan(DEFAULT_MAX_DISTANCE);
    expect(dist(await q('what temperature do I fire pottery at'), p[2])).toBeLessThan(DEFAULT_MAX_DISTANCE);
  });
});
