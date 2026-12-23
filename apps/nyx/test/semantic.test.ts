import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { withUser } from '../src/db.ts';
import { nyxSearch } from '../src/tools.ts';
import { EMBED_DIM, embedOnce, teiModelApi, modelId, startEmbedJob, type Embedded, type ModelApi, type SemanticConfig } from '../src/semantic.ts';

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

  it('with it on, a page that shares no word with the question is found by meaning', async () => {
    const out = ids(await search(w.ben, 'ceramics', on));
    expect(out).toContain(companyPage);
    expect(out).toContain(atlasPage);
    expect(out).toContain(mineBen);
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

