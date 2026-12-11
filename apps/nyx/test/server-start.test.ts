import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { teiStub } from './tei-stub.ts';

// These start the real `node src/server.ts` the way the image does, and talk to it over HTTP.
const KEY = 'm'.repeat(40);
const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

async function modelService(): Promise<{ embed: string; rerank: string; hits: () => number }> {
  const e = await teiStub('embed', KEY), r = await teiStub('rerank', KEY);
  cleanups.push(() => { e.close(); r.close(); });
  return { embed: e.url, rerank: r.url, hits: () => e.hits() + r.hits() };
}
const free = async () => new Promise<number>((res) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

async function core(db: TestDb, env: Record<string, string>): Promise<{ base: string; proc: ChildProcess; out: () => string; exited: Promise<number | null> }> {
  const port = await free();
  const proc = spawn('node', ['src/server.ts'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { PATH: process.env.PATH!, NYX_DATABASE_URL: db.appUrl, NYX_PORT: String(port), NYX_DEV: '1', NYX_PUBLIC_URL: 'http://127.0.0.1:43940', ...env },
  });
  let out = '';
  proc.stdout!.on('data', (d) => { out += d; }); proc.stderr!.on('data', (d) => { out += d; });
  const exited = new Promise<number | null>((r) => proc.on('exit', (c) => r(c)));
  cleanups.push(() => { proc.kill('SIGTERM'); });
  return { base: `http://127.0.0.1:${port}`, proc, out: () => out, exited };
}
async function until(fn: () => Promise<boolean> | boolean, ms = 15_000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; }
async function mcpSearch(base: string, user: string, q: string): Promise<string> {
  const token = (await (await fetch(`${base}/dev/token?user=${user}`)).json()).token as string;
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nyx_search', arguments: { q } } }) });
  return (await r.json()).result.content[0].text as string;
}
const ready = async (base: string) => until(async () => { try { return (await fetch(`${base}/healthz`)).ok; } catch { return false; } });

describe('the real server process and meaning search', () => {
  it('NYX_SEMANTIC off (the default): the model service is never called, by a search or by a job', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze recipes', body: 'clay body' });
    const m = await modelService();
    const c = await core(db, { NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
    expect(await ready(c.base)).toBe(true);
    expect(await mcpSearch(c.base, 'ben', 'glaze')).toContain('Glaze recipes');
    expect(await mcpSearch(c.base, 'ben', 'ceramics')).toBe('Nyx has nothing on this');
    await new Promise((r) => setTimeout(r, 2500)); // longer than the job's first tick
    expect(m.hits()).toBe(0);
    expect((await db.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n).toBe(0);
  });

  it('NYX_SEMANTIC=1: the job embeds the pages, and a search finds a page by meaning through /mcp', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze recipes', body: 'clay body' });
    await addPage(db, { place: 'mine', owner: w.cleo, title: 'Cleo pottery diary', body: 'private clay notes' });
    const m = await modelService();
    const c = await core(db, { NYX_SEMANTIC: '1', NYX_SEMANTIC_MAX_DISTANCE: '0.5', NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
    expect(await ready(c.base)).toBe(true);
    expect(await until(async () => (await db.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n === 2)).toBe(true);
    const found = await mcpSearch(c.base, 'ben', 'ceramics');
    expect(found).toContain('Glaze recipes');
    expect(found).not.toContain('Cleo pottery diary');
    expect(c.out()).not.toMatch(/clay|pottery|Glaze/i); // the process log carries no page text
  });

  it('NYX_SEMANTIC=1 on a database without the table stops with a clear message', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    await db.admin.query('drop table nyx.page_embeddings');
    const m = await modelService();
    const c = await core(db, { NYX_SEMANTIC: '1', NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
    expect(await c.exited).toBe(1);
    expect(c.out()).toMatch(/no meaning-search table/);
  });

  it('a NYX_SEMANTIC_MAX_DISTANCE that is not a number from 0 (exclusive) to 2 stops the start', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const m = await modelService();
    for (const bad of ['abc', '0', '-1', '3', 'NaN', '0.5x']) {
      const c = await core(db, { NYX_SEMANTIC: '1', NYX_SEMANTIC_MAX_DISTANCE: bad, NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
      expect(await c.exited, bad).toBe(1);
      expect(c.out(), bad).toMatch(/NYX_SEMANTIC_MAX_DISTANCE must be a number/);
    }
    const ok = await core(db, { NYX_SEMANTIC: '1', NYX_SEMANTIC_MAX_DISTANCE: '2', NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
    expect(await ready(ok.base)).toBe(true);
  });

  it('NYX_SEMANTIC=1 needs both model addresses and a 32-byte key', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const c = await core(db, { NYX_SEMANTIC: '1', NYX_EMBED_URL: 'http://127.0.0.1:1', NYX_RERANK_URL: 'http://127.0.0.1:1', NYX_MODEL_KEY: 'short' });
    expect(await c.exited).toBe(1);
    expect(c.out()).toMatch(/NYX_MODEL_KEY/);
  });
});

describe('the model settings', () => {
  it('NYX_SEMANTIC=1 with only one of the two addresses stops the start', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const m = await modelService();
    for (const only of [{ NYX_EMBED_URL: m.embed }, { NYX_RERANK_URL: m.rerank }, { NYX_MODEL_URL: m.embed }] as Record<string, string>[]) {
      const c = await core(db, { NYX_SEMANTIC: '1', NYX_MODEL_KEY: KEY, ...only });
      expect(await c.exited, JSON.stringify(Object.keys(only))).toBe(1);
      expect(c.out()).toMatch(/NYX_EMBED_URL, NYX_RERANK_URL and NYX_MODEL_KEY/);
    }
  });

  it('the id from NYX_EMBED_MODEL is what is recorded with each vector (the default id when unset)', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze recipes', body: 'clay body' });
    const e = await teiStub('embed', KEY, { model: 'example/other-embedder' }), r = await teiStub('rerank', KEY);
    cleanups.push(() => { e.close(); r.close(); });
    const c = await core(db, { NYX_SEMANTIC: '1', NYX_EMBED_URL: e.url, NYX_RERANK_URL: r.url, NYX_MODEL_KEY: KEY, NYX_EMBED_MODEL: 'example/other-embedder' });
    expect(await ready(c.base)).toBe(true);
    expect(await until(async () => (await db.admin.query("select count(*)::int as n from nyx.page_embeddings where model = 'example/other-embedder@' || 'aaaaaaaaaaaa' and dim = 768")).rows[0].n === 1)).toBe(true);
  });

  it('a service that runs a different model than NYX_EMBED_MODEL names is refused: nothing is stored, and search answers as plain search', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze recipes', body: 'clay body' });
    const e = await teiStub('embed', KEY, { model: 'example/wrong-embedder' }), r = await teiStub('rerank', KEY);
    cleanups.push(() => { e.close(); r.close(); });
    const c = await core(db, { NYX_SEMANTIC: '1', NYX_EMBED_URL: e.url, NYX_RERANK_URL: r.url, NYX_MODEL_KEY: KEY });
    expect(await ready(c.base)).toBe(true);
    await new Promise((x) => setTimeout(x, 3000));
    expect((await db.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n).toBe(0);
    expect(e.bodies.length).toBe(0); // /embed was never even called
    expect(await mcpSearch(c.base, 'ben', 'ceramics')).toBe('Nyx has nothing on this');
    expect(await mcpSearch(c.base, 'ben', 'glaze')).toContain('Glaze recipes');
  });
});

describe('NYX_MODEL_KEY characters', () => {
  it('a key with a quote, a backslash, a tab, a newline, a space or a non-ASCII letter stops the start, and the message never shows the key', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const m = await modelService();
    for (const bad of ['"', '\\', '\t', '\n', ' ', 'é', ')', '|']) {
      const key = `keyfragmentAAAAAAAAAA${bad}keyfragmentBBBBBBBBBB`;
      const c = await core(db, { NYX_SEMANTIC: '1', NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: key });
      expect(await c.exited, JSON.stringify(bad)).toBe(1);
      expect(c.out(), JSON.stringify(bad)).toMatch(/NYX_MODEL_KEY may only hold letters, digits and/);
      expect(c.out(), JSON.stringify(bad)).not.toMatch(/keyfragment/);
    }
    const ok = await core(db, { NYX_SEMANTIC: '1', NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
    expect(await ready(ok.base)).toBe(true);
  });
});

describe('NYX_RERANK_BUDGET_MS', () => {
  it('anything but a whole number of milliseconds from 50 to 2000 stops the start; a valid one starts', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const m = await modelService();
    for (const bad of ['abc', '0', '49', '2001', '1.5', '-5', '10s']) {
      const c = await core(db, { NYX_SEMANTIC: '1', NYX_RERANK_BUDGET_MS: bad, NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
      expect(await c.exited, bad).toBe(1);
      expect(c.out(), bad).toMatch(/NYX_RERANK_BUDGET_MS must be a whole number/);
    }
    const ok = await core(db, { NYX_SEMANTIC: '1', NYX_RERANK_BUDGET_MS: '800', NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
    expect(await ready(ok.base)).toBe(true);
  });
});

describe('NYX_RERANK_BUDGET_MS reaches the search', () => {
  it('with a slow reranker, a search through /mcp ends at the configured budget (300 ms), and still answers', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze recipes', body: 'clay body' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Kiln log', body: 'pottery glaze firing' });
    const e = await teiStub('embed', KEY), r = await teiStub('rerank', KEY, { delayMs: 5000 });
    cleanups.push(() => { e.close(); r.close(); });
    const c = await core(db, { NYX_SEMANTIC: '1', NYX_RERANK_BUDGET_MS: '300', NYX_SEMANTIC_MAX_DISTANCE: '0.9', NYX_EMBED_URL: e.url, NYX_RERANK_URL: r.url, NYX_MODEL_KEY: KEY });
    expect(await ready(c.base)).toBe(true);
    expect(await until(async () => (await db.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n === 2)).toBe(true);
    await mcpSearch(c.base, 'ben', 'glaze'); // the first call also pays for the model check
    const t0 = Date.now();
    const out = await mcpSearch(c.base, 'ben', 'glaze');
    const took = Date.now() - t0;
    expect(out).toContain('Glaze recipes');
    expect(r.hits()).toBeGreaterThan(0);
    expect(took).toBeLessThan(1000);
  });
});

describe('NYX_RERANK_TOP_K and the late counter in the real process', () => {
  it('anything but a whole number from 2 to 25 stops the start', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const m = await modelService();
    for (const bad of ['abc', '0', '1', '26', '2.5', '-3']) {
      const c = await core(db, { NYX_SEMANTIC: '1', NYX_RERANK_TOP_K: bad, NYX_EMBED_URL: m.embed, NYX_RERANK_URL: m.rerank, NYX_MODEL_KEY: KEY });
      expect(await c.exited, bad).toBe(1);
      expect(c.out(), bad).toMatch(/NYX_RERANK_TOP_K must be a whole number from 2 to 25/);
    }
  });

  it('NYX_RERANK_TOP_K sets how many candidates /rerank gets (default 10), and a late rerank is counted in the log without any query text', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const w = await seedWorld(db);
    for (let i = 0; i < 14; i++) await addPage(db, { place: 'company', owner: w.ana, title: `Glaze page ${i}`, body: `clay kiln glaze ${i}` });
    const e = await teiStub('embed', KEY), r = await teiStub('rerank', KEY), slow = await teiStub('rerank', KEY, { delayMs: 5000 });
    cleanups.push(() => { e.close(); r.close(); slow.close(); });
    const ask = async (extra: Record<string, string>, rr: { url: string }) => {
      const c = await core(db, { NYX_SEMANTIC: '1', NYX_SEMANTIC_MAX_DISTANCE: '0.9', NYX_EMBED_URL: e.url, NYX_RERANK_URL: rr.url, NYX_MODEL_KEY: KEY, ...extra });
      expect(await ready(c.base)).toBe(true);
      expect(await until(async () => (await db.admin.query('select count(*)::int as n from nyx.page_embeddings')).rows[0].n === 14)).toBe(true);
      await mcpSearch(c.base, 'ben', 'glaze zebracanary');
      return c;
    };
    await ask({}, r);
    expect(r.bodies.at(-1).texts.length).toBe(10);
    await ask({ NYX_RERANK_TOP_K: '3' }, r);
    expect(r.bodies.at(-1).texts.length).toBe(3);
    const c = await ask({ NYX_RERANK_BUDGET_MS: '200' }, slow);
    expect(await until(() => c.out().includes('counter rerank_late=1'))).toBe(true);
    expect(c.out()).not.toMatch(/zebracanary/i);
  });
});

describe('production start checks', () => {
  const prod = { NODE_ENV: 'production', NYX_DEV: '', NYX_PUBLIC_URL: 'https://nyx.example.com', NYX_JWT_KEYS: `k1:${'a'.repeat(43)}`, NYX_COOKIE_KEY: 'b'.repeat(43), NYX_EDGE_KEY: 'e'.repeat(40) };
  it('refuses to start when Google is configured and NYX_ALLOWED_EMAILS is empty', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const c = await core(db, { ...prod, NYX_GOOGLE_CLIENT_ID: 'id.example.com', NYX_GOOGLE_CLIENT_SECRET: 'x'.repeat(24), NYX_ALLOWED_EMAILS: ' , ' });
    expect(await c.exited).toBe(1);
    expect(c.out()).toMatch(/NYX_ALLOWED_EMAILS must not be empty/);
  });
  it('starts with the same settings once the list is set, and without Google it does not need the list', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const a = await core(db, { ...prod, NYX_GOOGLE_CLIENT_ID: 'id.example.com', NYX_GOOGLE_CLIENT_SECRET: 'x'.repeat(24), NYX_ALLOWED_EMAILS: 'owner@example.com' });
    expect(await ready(a.base)).toBe(true);
    const b = await core(db, { ...prod });
    expect(await ready(b.base)).toBe(true);
  });
  it('a request line in the log has no query string and no cookie', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const c = await core(db, { ...prod });
    expect(await ready(c.base)).toBe(true);
    await fetch(`${c.base}/auth/google/callback?code=SECRETCODE&state=SECRETSTATE`, { headers: { cookie: '__Host-nyx=SECRETCOOKIE' }, redirect: 'manual' });
    await new Promise((r) => setTimeout(r, 200));
    expect(c.out()).toContain('/auth/google/callback');
    expect(c.out()).not.toMatch(/SECRET/);
  });
});
