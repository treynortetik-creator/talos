import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { teiStub, type TeiStub } from './tei-stub.ts';
import { addPage, as, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { withUser } from '../src/db.ts';
import { nyxSearch } from '../src/tools.ts';
import { counters, DEFAULT_RERANK_BUDGET_MS, DEFAULT_RERANK_TOP_K, EMBED_DIM, mergeMeaning, embedOnce, teiModelApi, modelId, startEmbedJob, type Embedded, type ModelApi, type SemanticConfig } from '../src/semantic.ts';

// A stand-in for the model service with the same API. Meaning = which concept words a text uses. `tag` names the "model"; `dims` its length.
const CONCEPTS: string[][] = [['pottery', 'clay', 'glaze', 'kiln', 'ceramics'], ['tax', 'invoice', 'finance', 'budget'], ['hiring', 'interview', 'recruit']];
function stubApi(opts: { tag?: string; dims?: number; fail?: boolean; failMessage?: string } = {}): ModelApi & { embedCalls: number } {
  const dims = opts.dims ?? EMBED_DIM;
  const vec = (t: string) => {
    const w = t.toLowerCase().split(/[^a-z]+/);
    const v = new Array(dims).fill(0);
    CONCEPTS.forEach((cs, i) => { v[i] = w.filter((x) => cs.includes(x)).length; });
    v[dims - 1] = 0.001;
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const info = { model: opts.tag ?? 'stub-a' };
  const api = {
    embedCalls: 0,
    async info() { if (opts.fail) throw new Error(opts.failMessage ?? 'down'); return { ...info, dim: dims }; },
    async embed(texts: string[]): Promise<Embedded> { api.embedCalls++; if (opts.fail) throw new Error(opts.failMessage ?? 'down'); return { ...info, dim: dims, vectors: texts.map(vec) }; },
    async rerank(_q: string, docs: string[]) { if (opts.fail) throw new Error('down'); return docs.map((_d, i) => -i); },
  };
  return api;
}

let db: TestDb; let w: World;
const vectorPresent = async () => (await db.admin.query("select to_regclass('nyx.page_embeddings') is not null as t")).rows[0].t as boolean;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });
const search = (who: string, q: string, sem: SemanticConfig | null | undefined, place?: string) =>
  withUser(db.app, who, (c) => nyxSearch(c, who, { q, ...(place ? { place } : {}) }, sem));
const ids = (text: string) => [...text.matchAll(/^- ([0-9a-f-]{36}) \|/gm)].map((m) => m[1]);

describe('migrations 013 and 018 with pgvector present', () => {
  it('creates the table with FORCE RLS, and nyx_app can read but not write it', async () => {
    expect(await vectorPresent()).toBe(true);
    const r = await db.admin.query("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'nyx.page_embeddings'::regclass");
    expect(r.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const g = await db.admin.query("select has_table_privilege('nyx_app','nyx.page_embeddings','select') as s, has_table_privilege('nyx_app','nyx.page_embeddings','insert') as i, has_table_privilege('nyx_app','nyx.page_embeddings','update') as u, has_table_privilege('nyx_app','nyx.page_embeddings','delete') as d");
    expect(g.rows[0]).toEqual({ s: true, i: false, u: false, d: false });
  });
});

describe('meaning search, and what it must never show', () => {
  const api = stubApi();
  const on: SemanticConfig = { api, maxDistance: 0.5 };
  let mineBen: string; let atlasPage: string; let companyPage: string; let mineAna: string;
  beforeAll(async () => {
    companyPage = await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze recipes', body: 'clay body, kiln schedule' });
    atlasPage = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Atlas kiln log', body: 'pottery firing' });
    mineBen = await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben private clay notes', body: 'my pottery glaze secrets' });
    mineAna = await addPage(db, { place: 'mine', owner: w.ana, title: 'Ana private tax notes', body: 'finance and budget' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Hiring handbook', body: 'interview steps', });
    while (await embedOnce(db.app, api)) { /* drain */ }
  });

  it('with NYX_SEMANTIC off (no config) the answer is the plain answer, and a meaning-only page does not appear', async () => {
    expect(await search(w.ben, 'ceramics', null)).toBe('Nyx has nothing on this');
    expect(await search(w.ben, 'ceramics', undefined)).toBe('Nyx has nothing on this');
    const plainBefore = await search(w.ben, 'glaze', null);
    expect(ids(plainBefore)).toContain(companyPage);
    expect(api.embedCalls).toBeGreaterThan(0); // (the job's calls only: none came from the searches above)
    const before = api.embedCalls;
    await search(w.ben, 'glaze', null);
    expect(api.embedCalls).toBe(before);
  });

  it('with it on, a page that shares no word with the question is found by meaning', async () => {
    const out = ids(await search(w.ben, 'ceramics', on));
    expect(out).toContain(companyPage);
    expect(out).toContain(atlasPage);
    expect(out).toContain(mineBen);
  });

  it('an unrelated question still finds nothing', async () => {
    expect(await search(w.ben, 'volcano', on)).toBe('Nyx has nothing on this');
  });

  it('never shows a page the reader cannot read: another person\'s mine page, a team page outside the team, a disabled person', async () => {
    const cleo = ids(await search(w.cleo, 'ceramics', on)); // not in Atlas, not Ben
    expect(cleo).toContain(companyPage);
    expect(cleo).not.toContain(atlasPage);
    expect(cleo).not.toContain(mineBen);
    const ana = ids(await search(w.ana, 'ceramics', on));
    expect(ana).toContain(atlasPage);
    expect(ana).not.toContain(mineBen);
    expect(await search(w.dev, 'ceramics', on)).toBe('Nyx has nothing on this');
    expect(ids(await search(w.ben, 'tax finance', on))).not.toContain(mineAna);
  });

  it('a removed member loses a team page from meaning search at once', async () => {
    expect(ids(await search(w.ben, 'ceramics', on))).toContain(atlasPage);
    await db.admin.query('delete from nyx.team_members where team_id = $1 and user_id = $2', [w.atlas, w.ben]);
    try { expect(ids(await search(w.ben, 'ceramics', on))).not.toContain(atlasPage); }
    finally { await db.admin.query('insert into nyx.team_members (team_id, user_id) values ($1, $2)', [w.atlas, w.ben]); }
  });

  it('the place filter holds for meaning results', async () => {
    const out = ids(await search(w.ben, 'ceramics', on, 'company'));
    expect(out).toEqual([companyPage]);
  });

  it('the table itself, read as nyx_app, shows only embeddings of pages the reader can see', async () => {
    const n = async (who: string | null) => Number((await as(db, who, 'select count(*)::int as n from nyx.page_embeddings')).rows[0].n);
    expect(await n(null)).toBe(0);
    expect(await n(w.dev)).toBe(0);
    const total = Number((await db.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n);
    expect(total).toBeGreaterThanOrEqual(5);
    // cleo: company pages only (Glaze recipes, Hiring handbook)
    expect(await n(w.cleo)).toBe(2);
    expect(await n(w.ben)).toBe(4); // company x2, Atlas page, own mine page
  });

  it('nyx_app cannot write the table directly, and the definer functions refuse a stale page version', async () => {
    await expect(as(db, w.ben, "insert into nyx.page_embeddings (page_id, page_version, model, dim, embedding) values ($1, 1, 'x', 768, array_fill(0.5::real, array[768])::public.vector)", [mineBen])).rejects.toThrow(/permission denied/);
    const ok = (await as(db, null, "select nyx.embed_store($1, 99, 'x', 3, '[1,2,3]') as ok", [mineBen])).rows[0].ok;
    expect(ok).toBe(false);
  });
});

describe('the embedding job and model changes', () => {
  it('embeds new and changed pages; a model change re-embeds and never mixes models', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    try {
      const a = stubApi({ tag: 'stub-a' });
      const p1 = await addPage(d2, { place: 'company', owner: w2.ana, title: 'Kiln basics', body: 'clay and glaze' });
      const p2 = await addPage(d2, { place: 'company', owner: w2.ana, title: 'Tax calendar', body: 'invoice finance' });
      expect(await embedOnce(d2.app, a)).toBe(2);
      expect(await embedOnce(d2.app, a)).toBe(0); // nothing pending
      // A changed page (new version) is embedded again, the other is left alone.
      await d2.admin.query("update nyx.pages set body = 'clay glaze kiln pottery', version = version + 1 where id = $1", [p1]);
      expect(await embedOnce(d2.app, a)).toBe(1);
      const rows = async () => (await d2.admin.query('select page_id, model, dim, page_version from nyx.page_embeddings order by page_id')).rows;
      expect((await rows()).every((r) => r.model === modelId({ model: 'stub-a' }) && r.dim === 768)).toBe(true);

      // Switch to another model (same length: every vector is 768 numbers).
      const b = stubApi({ tag: 'stub-b' });
      const sem: SemanticConfig = { api: b, maxDistance: 0.5, rerank: false };
      // Before the job runs, a query made by model B must not meet A's vectors (different name): plain answer only.
      const early = await withUser(d2.app, w2.ben, (c) => nyxSearch(c, w2.ben, { q: 'ceramics' }, sem));
      expect(early).toBe('Nyx has nothing on this');
      expect(await embedOnce(d2.app, b)).toBe(2);
      const after = await rows();
      expect(after.length).toBe(2); // replaced, not added beside
      expect(after.every((r) => r.model === modelId({ model: 'stub-b' }) && r.dim === 768)).toBe(true);
      const late = await withUser(d2.app, w2.ben, (c) => nyxSearch(c, w2.ben, { q: 'ceramics' }, sem));
      expect(ids(late)).toContain(p1);
      expect(ids(late)).not.toContain(p2);
    } finally { await d2.drop(); }
  });

  it('two models are kept apart: a vector from model A never answers a query from model B', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    try {
      const p1 = await addPage(d2, { place: 'company', owner: w2.ana, title: 'Kiln basics', body: 'clay and glaze' });
      await embedOnce(d2.app, stubApi({ tag: 'stub-a' }));
      const sem: SemanticConfig = { api: stubApi({ tag: 'stub-b' }), maxDistance: 0.5, rerank: false };
      expect(await withUser(d2.app, w2.ben, (c) => nyxSearch(c, w2.ben, { q: 'ceramics' }, sem))).toBe('Nyx has nothing on this');
      await embedOnce(d2.app, stubApi({ tag: 'stub-b' }));
      expect(ids(await withUser(d2.app, w2.ben, (c) => nyxSearch(c, w2.ben, { q: 'ceramics' }, sem)))).toEqual([p1]);
    } finally { await d2.drop(); }
  });

  it('a model that changes under the job mid-batch is refused (no mixed vectors)', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    try {
      await addPage(d2, { place: 'company', owner: w2.ana, title: 'Kiln basics', body: 'clay' });
      const a = stubApi({ tag: 'stub-a' });
      const flip: ModelApi = { ...a, embed: async (t, ms) => ({ ...(await a.embed(t, ms)), model: 'stub-other' }) };
      await expect(embedOnce(d2.app, flip)).rejects.toThrow(/model changed/);
      expect((await d2.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n).toBe(0);
    } finally { await d2.drop(); }
  });
});

describe('fallback to plain search', () => {
  let d2: TestDb; let w2: World; let page: string;
  beforeAll(async () => {
    d2 = await createTestDb(); w2 = await seedWorld(d2);
    page = await addPage(d2, { place: 'company', owner: w2.ana, title: 'Glaze recipes', body: 'clay' });
    await embedOnce(d2.app, stubApi());
  });
  afterAll(async () => { await d2.drop(); });
  const run = (q: string, sem: SemanticConfig | null) => withUser(d2.app, w2.ben, (c) => nyxSearch(c, w2.ben, { q }, sem));

  it('a model service that errors gives the plain answer', async () => {
    const plain = await run('glaze', null);
    expect(await run('glaze', { api: stubApi({ fail: true }) })).toBe(plain);
    expect(await run('ceramics', { api: stubApi({ fail: true }) })).toBe('Nyx has nothing on this');
  });

  it('a model service that hangs gives the plain answer within the 2 seconds (at the query embed own 1 s limit)', async () => {
    const hang = http.createServer(() => { /* never answers */ });
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const port = (hang.address() as { port: number }).port;
    const api = teiModelApi({ embedUrl: `http://127.0.0.1:${port}`, rerankUrl: `http://127.0.0.1:${port}`, key: 'k'.repeat(40) });
    const t0 = Date.now();
    const out = await run('glaze', { api });
    const took = Date.now() - t0;
    hang.closeAllConnections(); hang.close();
    expect(ids(out)).toContain(page); // the plain hit
    expect(took).toBeGreaterThanOrEqual(950);
    expect(took).toBeLessThan(2000);
  });

  it('a failed meaning query does not poison the transaction (the savepoint)', async () => {
    const bad: SemanticConfig = { api: { ...stubApi(), embed: async () => ({ model: 'm', dim: 2, vectors: [[1, 2]] }) } };
    // Dimension 2 against stored length-4 vectors: the filter excludes them; no error, plain answer.
    expect(ids(await run('glaze', bad))).toContain(page);
    // A vector with NaN text would fail to parse inside SQL: the caller's transaction must survive.
    const nan: SemanticConfig = { api: { ...stubApi(), embed: async () => ({ model: 'm', dim: 1, vectors: [[Number.NaN]] }) } };
    expect(ids(await run('glaze', nan))).toContain(page);
  });
});

describe('page text is never logged', () => {
  it('the job logs counts and error classes only, even when the model service error quotes a page', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    try {
      const canary = 'ZEBRA-CANARY-4471';
      await addPage(d2, { place: 'company', owner: w2.ana, title: `Title ${canary}`, body: `Body ${canary}` });
      const lines: string[] = [];
      const good = stubApi();
      const stop = startEmbedJob(d2.app, { ...good, embed: async (t, ms) => { if (!lines.length) throw Object.assign(new Error(`echo: ${t.join(' ')} ${canary}`), { name: 'ModelError' }); return good.embed(t, ms); } }, { intervalMs: 50, log: (m) => lines.push(m) });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !lines.some((l) => l.startsWith('embedded'))) await new Promise((r) => setTimeout(r, 100));
      stop();
      expect(lines.some((l) => l.startsWith('embedded 1'))).toBe(true);
      expect(lines.join('\n')).not.toContain(canary);
      expect(lines.some((l) => l.includes('ModelError'))).toBe(true);
    } finally { await d2.drop(); }
  });
});

describe('the database part of the 2 s budget', () => {
  it('the meaning query runs under the remaining budget (at most 2 s), not the request\'s 5 s, and the setting is put back after', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    try {
      await addPage(d2, { place: 'company', owner: w2.ana, title: 'Glaze recipes', body: 'clay' });
      await embedOnce(d2.app, stubApi());
      await withUser(d2.app, w2.ben, async (c) => {
        const seen: string[] = [];
        const spy = new Proxy(c, { get(t, k) {
          if (k !== 'query') return (t as any)[k];
          return async (sql: any, ...rest: any[]) => {
            if (typeof sql === 'string' && sql.includes('nyx.page_embeddings')) seen.push((await c.query('show statement_timeout')).rows[0].statement_timeout);
            return (c.query as any)(sql, ...rest);
          };
        } }) as typeof c;
        const before = (await c.query('show statement_timeout')).rows[0].statement_timeout;
        const hits = await mergeMeaning(spy, { api: stubApi(), maxDistance: 0.5, rerank: false }, 'ceramics', null, []);
        expect(hits.length).toBe(1);
        expect(before).toBe('5s');
        expect(seen.length).toBe(1);
        const ms = seen[0].endsWith('ms') ? parseInt(seen[0]) : parseInt(seen[0]) * 1000;
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(2000);
        expect((await c.query('show statement_timeout')).rows[0].statement_timeout).toBe('5s');
      });
    } finally { await d2.drop(); }
  });
});

describe('the reranker reorders the merged list (plain and meaning results, reciprocal rank fusion first)', () => {
  it('without the reranker the order is the merged order; with it the reranker\'s scores decide; a reranker that fails leaves the merged order', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    const KEY = 'k'.repeat(40);
    const e: TeiStub = await teiStub('embed', KEY), r: TeiStub = await teiStub('rerank', KEY);
    try {
      const longBody = Array.from({ length: 400 }, (_x, i) => `w${i}`).join(' ') + ' glaze';
      await addPage(d2, { place: 'company', owner: w2.ana, title: 'Glaze recipes', body: 'clay and kiln' });
      await addPage(d2, { place: 'company', owner: w2.ana, title: 'Kiln log', body: 'pottery firing glaze' });
      await addPage(d2, { place: 'company', owner: w2.ana, title: 'Clay notes', body: longBody });
      const api = teiModelApi({ embedUrl: e.url, rerankUrl: r.url, key: KEY });
      while (await embedOnce(d2.app, api)) { /* drain */ }
      const run = (sem: SemanticConfig) => withUser(d2.app, w2.ben, async (c) => (await mergeMeaning(c, sem, 'glaze', null, [])).map((h) => h.title));
      const merged = await run({ api, maxDistance: 0.9, rerank: false });
      expect(merged.length).toBe(3);
      expect(r.hits()).toBe(0); // no reranker call when it is off
      // A reranker in TEI's shape that scores the LAST candidate best (answering best first, with indexes), and keeps what it was sent.
      const seen: string[][] = [];
      const backwards: typeof fetch = async (url, init) => {
        if (!String(url).endsWith('/rerank')) return fetch(url, init);
        const texts = JSON.parse(String(init!.body)).texts as string[];
        seen.push(texts);
        const list = Array.from({ length: texts.length }, (_x, index) => ({ index, score: index })).sort((x, y) => y.score - x.score);
        return new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const rerankApi = teiModelApi({ embedUrl: e.url, rerankUrl: r.url, key: KEY }, async (u, i) => (String(u).endsWith('/info') || String(u).endsWith('/embed') ? fetch(u, i) : backwards(u, i)));
      const reranked = await run({ api: rerankApi, maxDistance: 0.9 });
      expect(reranked).toEqual([...merged].reverse());
      expect(seen.length).toBe(1);
      expect(seen[0].length).toBe(3);
      expect(Math.max(...seen[0].map((t) => t.split(/\s+/).length))).toBeLessThanOrEqual(180); // even the page with a 400-word body
      expect(seen[0].some((t) => t.split(/\s+/).length === 180)).toBe(true); // and that one was cut, not dropped
      const failing: ModelApi = { ...api, rerank: async () => { throw new Error('down'); } };
      expect(await run({ api: failing, maxDistance: 0.9 })).toEqual(merged);
    } finally { e.close(); r.close(); await d2.drop(); }
  });
});

describe('the time budgets: the reranker has its own, the query embed has its own, all inside the 2 s', () => {
  const KEY = 'k'.repeat(40);
  async function world(opts: { rerankDelay?: number; embedDelay?: number } = {}) {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    const fast = await teiStub('embed', KEY);
    const e = await teiStub('embed', KEY, { delayMs: opts.embedDelay }), r = await teiStub('rerank', KEY, { delayMs: opts.rerankDelay });
    for (const t of ['Glaze recipes|clay and kiln', 'Kiln log|pottery firing glaze', 'Clay notes|glaze clay']) { const [title, body] = t.split('|'); await addPage(d2, { place: 'company', owner: w2.ana, title, body }); }
    const fastApi = teiModelApi({ embedUrl: fast.url, rerankUrl: r.url, key: KEY });
    while (await embedOnce(d2.app, fastApi)) { /* drain */ }
    fast.close();
    const api = teiModelApi({ embedUrl: e.url, rerankUrl: r.url, key: KEY });
    const run = async (sem: SemanticConfig) => { const t0 = Date.now(); const titles = await withUser(d2.app, w2.ben, async (c) => (await mergeMeaning(c, sem, 'glaze', null, [])).map((h) => h.title)); return { titles, took: Date.now() - t0 }; };
    return { api, run, close: async () => { e.close(); r.close(); await d2.drop(); }, r };
  }

  it('a reranker that answers after its budget leaves the merged order, and the search ends at the budget, not at the 2 s', async () => {
    const x = await world({ rerankDelay: 3000 });
    try {
      const merged = (await x.run({ api: x.api, maxDistance: 0.9, rerank: false })).titles;
      expect(merged.length).toBe(3);
      const out = await x.run({ api: x.api, maxDistance: 0.9, rerankBudgetMs: 400 });
      expect(out.titles).toEqual(merged);
      expect(out.took).toBeGreaterThanOrEqual(350);
      expect(out.took).toBeLessThan(1200);
      expect(x.r.hits()).toBeGreaterThan(0); // it was asked, and it was late
      // the default budget is 1.2 s: still inside the 2 s
      const d = await x.run({ api: x.api, maxDistance: 0.9 });
      expect(d.titles).toEqual(merged);
      expect(d.took).toBeGreaterThanOrEqual(1150);
      expect(d.took).toBeLessThan(2000);
    } finally { await x.close(); }
  });

  it('a reranker that answers inside its budget is used', async () => {
    const x = await world({ rerankDelay: 100 });
    try {
      const merged = (await x.run({ api: x.api, maxDistance: 0.9, rerank: false })).titles;
      const out = await x.run({ api: x.api, maxDistance: 0.9, rerankBudgetMs: 1500 });
      expect(out.titles.length).toBe(3);
      expect(out.took).toBeGreaterThanOrEqual(90);
      expect(new Set(out.titles)).toEqual(new Set(merged));
    } finally { await x.close(); }
  });

  it('a query embed that is late gives the plain answer at its own limit (1 s), leaving time in the 2 s', async () => {
    const x = await world({ embedDelay: 3000 });
    try {
      const out = await x.run({ api: x.api, maxDistance: 0.9 });
      expect(out.titles).toEqual([]);
      expect(out.took).toBeGreaterThanOrEqual(950);
      expect(out.took).toBeLessThan(1500);
    } finally { await x.close(); }
  });
});

describe('rerank top-k, and the late counter', () => {
  const KEY = 'k'.repeat(40);
  it('the defaults are top 10 and 1200 ms', () => { expect(DEFAULT_RERANK_TOP_K).toBe(10); expect(DEFAULT_RERANK_BUDGET_MS).toBe(1200); });

  it('only the top K merged candidates go to /rerank (default 10); the rest follow in merged order', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    const e = await teiStub('embed', KEY), r = await teiStub('rerank', KEY);
    try {
      for (let i = 0; i < 14; i++) await addPage(d2, { place: 'company', owner: w2.ana, title: `Glaze page ${i}`, body: `clay kiln glaze ${i}` });
      const api = teiModelApi({ embedUrl: e.url, rerankUrl: r.url, key: KEY });
      while (await embedOnce(d2.app, api)) { /* drain */ }
      const seen: number[] = [];
      const backwards: typeof fetch = async (url, init) => {
        if (!String(url).endsWith('/rerank')) return fetch(url, init);
        const n = (JSON.parse(String(init!.body)).texts as string[]).length; seen.push(n);
        const list = Array.from({ length: n }, (_x, index) => ({ index, score: index })).sort((x, y) => y.score - x.score);
        return new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const rapi = teiModelApi({ embedUrl: e.url, rerankUrl: r.url, key: KEY }, async (u, i) => (String(u).endsWith('/rerank') ? backwards(u, i) : fetch(u, i)));
      const run = (sem: SemanticConfig) => withUser(d2.app, w2.ben, async (c) => (await mergeMeaning(c, sem, 'glaze', null, [])).map((h) => h.id));
      const merged = await run({ api: rapi, maxDistance: 0.9, rerank: false });
      expect(merged.length).toBe(14);
      const def = await run({ api: rapi, maxDistance: 0.9 });
      expect(seen).toEqual([10]);
      expect(def).toEqual([...merged.slice(0, 10).reverse(), ...merged.slice(10)]);
      const k4 = await run({ api: rapi, maxDistance: 0.9, rerankTopK: 4 });
      expect(seen).toEqual([10, 4]);
      expect(k4).toEqual([...merged.slice(0, 4).reverse(), ...merged.slice(4)]);
    } finally { e.close(); r.close(); await d2.drop(); }
  });

  it('a rerank that is late is skipped (merged order kept) and counted once, with a log line that has a number and no text; a rerank that fails otherwise is not counted', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    const e = await teiStub('embed', KEY), r = await teiStub('rerank', KEY, { delayMs: 3000 });
    try {
      for (let i = 0; i < 3; i++) await addPage(d2, { place: 'company', owner: w2.ana, title: `Zebra canary ${i}`, body: `clay glaze ${i}` });
      const api = teiModelApi({ embedUrl: e.url, rerankUrl: r.url, key: KEY });
      while (await embedOnce(d2.app, api)) { /* drain */ }
      const lines: string[] = [];
      const run = (sem: SemanticConfig) => withUser(d2.app, w2.ben, async (c) => (await mergeMeaning(c, sem, 'zebra canary glaze', null, [])).map((h) => h.id));
      const merged = await run({ api, maxDistance: 0.9, rerank: false });
      const before = counters.rerank_late;
      const out = await run({ api, maxDistance: 0.9, rerankBudgetMs: 300, log: (l) => lines.push(l) });
      expect(out).toEqual(merged);
      expect(counters.rerank_late).toBe(before + 1);
      expect(lines).toEqual([`counter rerank_late=${before + 1}`]);
      expect(lines.join(' ')).not.toMatch(/zebra|canary|glaze/i);
      // not late, just broken: counted as failed, not as late
      const failedBefore = counters.rerank_failed;
      const broken: SemanticConfig = { api: { ...api, rerank: async () => { throw new Error('model service answered 500'); } }, maxDistance: 0.9, log: (l) => lines.push(l) };
      expect(await run(broken)).toEqual(merged);
      expect(counters.rerank_late).toBe(before + 1);
      expect(counters.rerank_failed).toBe(failedBefore + 1);
      expect(lines).toEqual([`counter rerank_late=${before + 1}`, `counter rerank_failed=${failedBefore + 1}`]);
      // nonsense scores count as failed too
      const wrongCount: SemanticConfig = { api: { ...api, rerank: async () => [1] }, maxDistance: 0.9 };
      expect(await run(wrongCount)).toEqual(merged);
      expect(counters.rerank_failed).toBe(failedBefore + 2);
      // not tried: almost none of the 2 s left after the embed (the clock jumps 1.8 s once the embed has answered)
      const skippedBefore = counters.rerank_skipped; const realNow = Date.now.bind(Date); let jump = 0;
      const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + jump);
      try {
        const slowEmbed: SemanticConfig = { api: { ...api, embed: async (t, ms) => { const o = await api.embed(t, ms); jump = 1800; return o; } }, maxDistance: 0.9, log: (l) => lines.push(l) };
        expect(await run(slowEmbed)).toEqual(merged);
      } finally { spy.mockRestore(); }
      expect(counters.rerank_skipped).toBe(skippedBefore + 1);
      expect(lines.at(-1)).toBe(`counter rerank_skipped=${skippedBefore + 1}`);
      expect(counters.rerank_late).toBe(before + 1);
    } finally { e.close(); r.close(); await d2.drop(); }
  });
});

describe('a rebuilt service re-embeds', () => {
  it('the same embedder id served at another revision gets every page embedded again, and the old vectors are replaced, not kept beside', async () => {
    const d2 = await createTestDb(); const w2 = await seedWorld(d2);
    const KEY = 'k'.repeat(40);
    const a = await teiStub('embed', KEY, { sha: 'a'.repeat(40) }), b = await teiStub('embed', KEY, { sha: 'b'.repeat(40) });
    try {
      await addPage(d2, { place: 'company', owner: w2.ana, title: 'Kiln basics', body: 'clay and glaze' });
      const apiA = teiModelApi({ embedUrl: a.url, rerankUrl: a.url, key: KEY }), apiB = teiModelApi({ embedUrl: b.url, rerankUrl: b.url, key: KEY });
      expect(await embedOnce(d2.app, apiA)).toBe(1);
      expect(await embedOnce(d2.app, apiA)).toBe(0);
      expect(await embedOnce(d2.app, apiB)).toBe(1);
      const rows = (await d2.admin.query('select model from nyx.page_embeddings')).rows;
      expect(rows).toEqual([{ model: `BAAI/bge-base-en-v1.5@${'b'.repeat(12)}` }]);
    } finally { a.close(); b.close(); await d2.drop(); }
  });
});
