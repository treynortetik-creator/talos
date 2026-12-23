import { afterAll, describe, expect, it } from 'vitest';
import { teiStub, vec, type TeiStub } from './tei-stub.ts';
import { EMBED_DIM, teiModelApi } from '../src/semantic.ts';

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
});

describe('the TEI client: what it refuses', () => {
  it('a call without the right key is refused, and the error carries the status only', async () => {
    const e = await teiStub('embed', KEY); stubs.push(e);
    const bad = teiModelApi({ embedUrl: e.url, rerankUrl: e.url, key: 'x'.repeat(40) });
    await expect(bad.embed(['t'], 2000)).rejects.toThrow(/^model service answered 401$/);
  });
});

