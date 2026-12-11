// A request that sends its body too slowly is dropped, and one answered before its body arrived is hung up on rather than read to the end: no route
// lets a client hold a core socket by dripping bytes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { cleanScratch, rawExchange, scratch } from './import-helpers.ts';

let db: TestDb; let api: Api; let ana: Client;
beforeAll(async () => { db = await createTestDb(); await seedWorld(db); api = await startApi(db, { imports: { dir: scratch() }, requestBodyMs: 700 }); ana = await new Client(api).signIn('ana'); });
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

/** Headers for a body that never finishes (1 MB promised), then one byte every 150 ms. Resolves when the server closes, with how long that took. */
const drip = async (path: string, extra = '') => {
  const port = Number(new URL(api.base).port);
  const head = `POST ${path} HTTP/1.1\r\nhost: x\r\n${extra}content-type: application/json\r\ncontent-length: 1000000\r\n\r\n`;
  const t0 = Date.now();
  const chunks = [{ data: head }, ...Array.from({ length: 40 }, () => ({ data: 'x', after: 150 }))];
  const r = await rawExchange(port, chunks, 6000);
  return { ...r, ms: Date.now() - t0 };
};

describe('slow-drip requests', () => {
  it('main\'s server-wide clock is finite and longer than the longest upload', () => {
    expect(api.srv.requestTimeout).toBe(35 * 60_000);
    expect(api.srv.requestTimeout).toBeGreaterThan(30 * 60_000);
  });
  for (const path of ['/token', '/api/imports', '/upload/import/../token', '/api/imports/../me', '/upload/import/short']) {
    it(`${path}: the socket is closed within the limit, not held`, async () => {
      const r = await drip(path);
      expect(r.closed).toBe(true);
      expect(r.ms).toBeLessThan(2500);
    });
  }
  it('a route that waits for its body (a signed-in write) is dropped when the body takes longer than the limit', async () => {
    const r = await drip('/api/pages', `cookie: ${ana.cookie}\r\norigin: ${api.origin}\r\n`);
    expect(r.closed).toBe(true);
    expect(r.ms).toBeGreaterThan(600); expect(r.ms).toBeLessThan(2500);
  });
  for (const [path, extra] of [['/api/pages', 'content-type: application/json\r\n'], ['/token', 'content-type: application/x-www-form-urlencoded\r\n'], ['/mcp', 'content-type: application/json\r\n'], ['/auth/password', 'content-type: application/x-www-form-urlencoded\r\n']] as const) {
    it(`${path}: a POST answered before its body arrives leaves the connection usable (two answers on one socket, as on any server)`, async () => {
      const port = Number(new URL(api.base).port);
      const body = '{}';
      const r = await rawExchange(port, [
        { data: `POST ${path} HTTP/1.1\r\nhost: x\r\norigin: ${api.origin}\r\n${extra}content-length: ${body.length}\r\n\r\n` },
        { data: body, after: 150 }, // the answer (401, 400, 403...) is already out when this arrives
        { data: `GET /healthz HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`, after: 100 },
      ], 3000);
      expect((r.text.match(/HTTP\/1\.1 \d{3}/g) ?? []).length).toBe(2);
      expect(r.text).toMatch(/HTTP\/1\.1 200[\s\S]*"ok":true/);
    });
  }
  it('a connection that serves many requests collects no listeners (no leak warning)', async () => {
    const warnings: string[] = [];
    const on = (w: Error) => warnings.push(w.name);
    process.on('warning', on);
    try {
      const port = Number(new URL(api.base).port);
      const one = `GET /healthz HTTP/1.1\r\nhost: x\r\n\r\n`;
      await rawExchange(port, Array.from({ length: 25 }, (_, i) => ({ data: one, after: i ? 30 : 0 })), 1500);
      await new Promise((r) => setTimeout(r, 100));
    } finally { process.off('warning', on); }
    expect(warnings).toEqual([]);
  });
  it('a request that sends its whole body in time is not touched, whatever the limit', async () => {
    const port = Number(new URL(api.base).port);
    const r = await rawExchange(port, [{ data: `POST /api/pages HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}` }], 3000);
    expect(r.status).toBe(401);
  });
});
