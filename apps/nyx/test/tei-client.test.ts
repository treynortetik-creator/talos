import { afterAll, describe, expect, it } from 'vitest';
import { teiStub, vec, type TeiStub } from './tei-stub.ts';
import { readFileSync } from 'node:fs';
import { DEFAULT_MAX_DISTANCE, DEFAULT_RERANK_BUDGET_MS, DEFAULT_RERANK_TOP_K, MODEL_KEY_RE, RERANK_WORDS, EMBED_DIM, capWords, teiModelApi } from '../src/semantic.ts';

// The core's client against a stand-in with TEI's request and response shapes. test/tei-real.test.ts runs the same calls against the real image.
const KEY = 'k'.repeat(40);
const stubs: TeiStub[] = [];
afterAll(() => { for (const s of stubs) s.close(); });
async function pair(opts: { embedModel?: string; rerankModel?: string } = {}) {
  const e = await teiStub('embed', KEY, { model: opts.embedModel }), r = await teiStub('rerank', KEY, { model: opts.rerankModel });
  stubs.push(e, r);
  return { e, r, api: teiModelApi({ embedUrl: e.url, rerankUrl: `${r.url}/`, key: KEY }) };
}

describe('the TEI client: request shapes', () => {
  it('embed sends POST /embed {inputs, truncate: true} with the bearer, and returns one 768-number vector per text under the model id from settings', async () => {
    const { e, api } = await pair();
    const out = await api.embed(['clay glaze', 'invoice tax'], 2000);
    expect(e.bodies).toEqual([{ inputs: ['clay glaze', 'invoice tax'], truncate: true }]);
    expect(out.model).toBe(`BAAI/bge-base-en-v1.5@${'a'.repeat(12)}`); // the id from settings and the revision the service reports
    expect(out.dim).toBe(EMBED_DIM);
    expect(out.vectors).toEqual([vec('clay glaze'), vec('invoice tax')]);
  });

  it('rerank sends POST /rerank {query, texts, truncate: true}, and returns the scores in the order of the texts, whatever order TEI answers in', async () => {
    const { r, api } = await pair();
    const docs = ['invoice tax finance', 'pottery clay glaze', 'interview hiring'];
    const scores = await api.rerank('ceramics clay', docs, 2000);
    expect(r.bodies).toEqual([{ query: 'ceramics clay', texts: docs, truncate: true }]);
    expect(scores.length).toBe(3);
    expect(scores[1]).toBeGreaterThan(scores[0]); // the stub answers best first ([1, ...]); the client puts index 1's score at position 1
    expect(scores[1]).toBeGreaterThan(scores[2]);
  });

  it('each text sent to /rerank is capped at 180 words', async () => {
    const { r, api } = await pair();
    const long = Array.from({ length: 500 }, (_x, i) => `w${i}`).join(' ');
    await api.rerank('q', [long, 'short text'], 2000);
    const sent = r.bodies[0].texts as string[];
    expect(sent[0].split(' ').length).toBe(RERANK_WORDS);
    expect(sent[0].endsWith('w179')).toBe(true);
    expect(sent[1]).toBe('short text');
    expect(capWords('a   b\n c', 2)).toBe('a b');
  });
});

describe('the stored model id follows the revision', () => {
  it('the same id at another revision is another model id (so a rebuilt service re-embeds); a service that does not report its revision is refused', async () => {
    const a = await teiStub('embed', KEY, { sha: 'a'.repeat(40) }), b = await teiStub('embed', KEY, { sha: 'b'.repeat(40) });
    stubs.push(a, b);
    const ia = await teiModelApi({ embedUrl: a.url, rerankUrl: a.url, key: KEY }).info(2000);
    const ib = await teiModelApi({ embedUrl: b.url, rerankUrl: b.url, key: KEY }).info(2000);
    expect(ia.model).not.toBe(ib.model);
    expect(ia.model.startsWith('BAAI/bge-base-en-v1.5@')).toBe(true);
    const http = await import('node:http');
    const s = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model_id: 'BAAI/bge-base-en-v1.5' })); });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    stubs.push({ url: '', hits: () => 0, bodies: [], close: () => { s.closeAllConnections(); s.close(); } });
    const nosha = teiModelApi({ embedUrl: `http://127.0.0.1:${(s.address() as { port: number }).port}`, rerankUrl: 'http://127.0.0.1:1', key: KEY });
    await expect(nosha.info(2000)).rejects.toThrow(/revision/);
  });
});

describe('the TEI client: what it refuses', () => {
  it('a call without the right key is refused, and the error carries the status only', async () => {
    const e = await teiStub('embed', KEY); stubs.push(e);
    const bad = teiModelApi({ embedUrl: e.url, rerankUrl: e.url, key: 'x'.repeat(40) });
    await expect(bad.embed(['t'], 2000)).rejects.toThrow(/^model service answered 401$/);
  });

  it('a service that runs another model than the setting names is refused (its vectors would be recorded under the wrong id)', async () => {
    const { e, api } = await pair({ embedModel: 'example/other', rerankModel: 'example/other-r' });
    await expect(api.info(2000)).rejects.toThrow(/another model/);
    await expect(api.embed(['t'], 2000)).rejects.toThrow(/another model/);
    await expect(api.rerank('q', ['a'], 2000)).rejects.toThrow(/another model/);
    expect(e.bodies.length).toBe(0);
    // ...and the same service is fine when the setting names it
    const ok = teiModelApi({ embedUrl: e.url, rerankUrl: e.url, key: KEY, embedModel: 'example/other' });
    expect((await ok.embed(['t'], 2000)).model).toBe(`example/other@${'a'.repeat(12)}`);
  });

  it('settings choose the ids: the embedder id the core records is NYX_EMBED_MODEL', async () => {
    const e = await teiStub('embed', KEY, { model: 'example/mine' }); stubs.push(e);
    const api = teiModelApi({ embedUrl: e.url, rerankUrl: e.url, key: KEY, embedModel: 'example/mine' });
    expect((await api.info(2000)).model).toBe('example/mine@aaaaaaaaaaaa');
  });

  it('a vector of the wrong length, a wrong count, or a non-number is refused', async () => {
    const mk = async (answer: unknown) => {
      const http = await import('node:http');
      const s = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/info' ? JSON.stringify({ model_id: 'BAAI/bge-base-en-v1.5', model_sha: 'a'.repeat(40) }) : JSON.stringify(answer)); });
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      stubs.push({ url: '', hits: () => 0, bodies: [], close: () => { s.closeAllConnections(); s.close(); } });
      return teiModelApi({ embedUrl: `http://127.0.0.1:${(s.address() as { port: number }).port}`, rerankUrl: 'http://127.0.0.1:1', key: KEY });
    };
    await expect((await mk([[1, 2, 3]])).embed(['t'], 2000)).rejects.toThrow(/768/);
    await expect((await mk([vec('a')])).embed(['t', 'u'], 2000)).rejects.toThrow(/768/);
    await expect((await mk([new Array(768).fill(null)])).embed(['t'], 2000)).rejects.toThrow(/768/);
    await expect((await mk({ embeddings: [] })).embed(['t'], 2000)).rejects.toThrow(/768/);
  });

  it('a score list with a repeated or missing index is refused', async () => {
    const http = await import('node:http');
    const mk = async (answer: unknown) => {
      const s = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/info' ? JSON.stringify({ model_id: 'cross-encoder/ms-marco-MiniLM-L6-v2', model_sha: 'b'.repeat(40) }) : JSON.stringify(answer)); });
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      stubs.push({ url: '', hits: () => 0, bodies: [], close: () => { s.closeAllConnections(); s.close(); } });
      return teiModelApi({ embedUrl: 'http://127.0.0.1:1', rerankUrl: `http://127.0.0.1:${(s.address() as { port: number }).port}`, key: KEY });
    };
    for (const bad of [[{ index: 0, score: 1 }, { index: 0, score: 2 }], [{ index: 0, score: 1 }], [{ index: 0, score: 1 }, { index: 5, score: 2 }], [{ index: 0, score: 1 }, { index: 1, score: 'x' }], { scores: [1, 2] }]) {
      await expect((await mk(bad)).rerank('q', ['a', 'b'], 2000), JSON.stringify(bad)).rejects.toThrow(/score/);
    }
  });
});

describe('the documented defaults are the code\'s', () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  it('0.55, top 10 and 1200 ms appear in the code, the compose stack, DEPLOY.md and the README, and the old 0.45 nowhere', () => {
    expect([DEFAULT_MAX_DISTANCE, DEFAULT_RERANK_TOP_K, DEFAULT_RERANK_BUDGET_MS]).toEqual([0.55, 10, 1200]);
    expect(read('docker-compose.railway.yml')).toContain('NYX_SEMANTIC_MAX_DISTANCE:-0.55}');
    expect(read('src/server.ts')).toContain('0.55 is the default');
    const d = read('DEPLOY.md');
    expect(d).toMatch(/default 0\.55/);
    expect(d).toMatch(/p50 0\.374, p90 0\.516, p95 0\.546/);
    expect(d).toMatch(/default 10\)/);
    expect(d).toMatch(/default 1200/);
    expect(read('README.md')).toMatch(/NYX_SEMANTIC_MAX_DISTANCE=0\.55/);
    for (const f of ['DEPLOY.md', 'README.md', 'src/server.ts', 'docker-compose.railway.yml']) expect(read(f), f).not.toMatch(/0\.45/);
  });
  it('the key rule: 32 or more characters of letters, digits and . _ ~ + / = - only', () => {
    expect(MODEL_KEY_RE.test('k'.repeat(32))).toBe(true);
    expect(MODEL_KEY_RE.test('Ab1._~+/=-'.repeat(4))).toBe(true);
    expect(MODEL_KEY_RE.test('k'.repeat(31))).toBe(false);
    for (const bad of ['"', '\\', '\t', '\n', ' ', 'é', ')', '|']) expect(MODEL_KEY_RE.test(`${'k'.repeat(20)}${bad}${'k'.repeat(20)}`), JSON.stringify(bad)).toBe(false);
    expect(MODEL_KEY_RE.test(`${'k'.repeat(40)}\n`)).toBe(false);
  });
});
