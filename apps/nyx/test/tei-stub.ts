import http from 'node:http';
import { DEFAULT_EMBED_MODEL, DEFAULT_RERANK_MODEL, EMBED_DIM } from '../src/semantic.ts';

// A stand-in for one TEI service with TEI's real request and response shapes (test/tei-real.test.ts checks those shapes against the real image).
// Meaning = which concept words a text uses, spread over a 768-number vector. `bodies` records what the core sent, for the tests to look at.
const CONCEPTS: string[][] = [['pottery', 'clay', 'glaze', 'kiln', 'ceramics'], ['tax', 'invoice', 'finance', 'budget'], ['hiring', 'interview', 'recruit']];
export const vec = (t: string): number[] => {
  const w = t.toLowerCase().split(/[^a-z]+/);
  const v = new Array(EMBED_DIM).fill(0);
  CONCEPTS.forEach((cs, i) => { v[i] = w.filter((x) => cs.includes(x)).length; });
  v[EMBED_DIM - 1] = 0.001;
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

export interface TeiStub { url: string; hits: () => number; bodies: any[]; close: () => void }
export async function teiStub(role: 'embed' | 'rerank', key: string, opts: { model?: string; delayMs?: number; sha?: string } = {}): Promise<TeiStub> {
  const model = opts.model ?? (role === 'embed' ? DEFAULT_EMBED_MODEL : DEFAULT_RERANK_MODEL);
  let n = 0; const bodies: any[] = [];
  const srv = http.createServer((req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      if (req.url === '/health') return send(200, {});
      n++;
      if (req.headers.authorization !== `Bearer ${key}`) return send(401, { error: 'Unauthorized', error_type: 'Unauthorized' });
      if (req.method === 'GET' && req.url === '/info') return send(200, { model_id: model, model_sha: opts.sha ?? 'a'.repeat(40), model_type: role === 'embed' ? { embedding: { pooling: 'cls' } } : { reranker: { id2label: { 0: 'LABEL_0' } } } });
      let b: any; try { b = JSON.parse(raw); } catch { return send(422, { error: 'bad json' }); }
      bodies.push(b);
      if (opts.delayMs && (req.url === '/embed' || req.url === '/rerank')) { setTimeout(() => respond(b), opts.delayMs); return; }
      respond(b);
    });
    const respond = (b: any) => {
      if (req.method === 'POST' && req.url === '/embed' && role === 'embed' && Array.isArray(b.inputs)) return send(200, b.inputs.map(vec));
      if (req.method === 'POST' && req.url === '/rerank' && role === 'rerank' && typeof b.query === 'string' && Array.isArray(b.texts)) {
        const q = vec(b.query);
        const scored = b.texts.map((t: string, index: number) => ({ index, score: vec(t).reduce((a, x, i) => a + x * q[i], 0) }));
        return send(200, scored.sort((x: any, y: any) => y.score - x.score)); // TEI answers best first, with the original index
      }
      send(404, { error: 'not found' });
    };
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, hits: () => n, bodies, close: () => { srv.closeAllConnections(); srv.close(); } };
}
