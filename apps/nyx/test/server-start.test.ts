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

describe('production start checks', () => {
  const prod = { NODE_ENV: 'production', NYX_DEV: '', NYX_PUBLIC_URL: 'https://nyx.example.com', NYX_JWT_KEYS: `k1:${'a'.repeat(43)}`, NYX_COOKIE_KEY: 'b'.repeat(43), NYX_EDGE_KEY: 'e'.repeat(40) };
  it('refuses to start when Google is configured and NYX_ALLOWED_EMAILS is empty', async () => {
    const db = await createTestDb(); cleanups.push(() => db.drop());
    const c = await core(db, { ...prod, NYX_GOOGLE_CLIENT_ID: 'id.example.com', NYX_GOOGLE_CLIENT_SECRET: 'x'.repeat(24), NYX_ALLOWED_EMAILS: ' , ' });
    expect(await c.exited).toBe(1);
    expect(c.out()).toMatch(/NYX_ALLOWED_EMAILS must not be empty/);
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
