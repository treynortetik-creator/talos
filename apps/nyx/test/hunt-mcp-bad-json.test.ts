import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { connect, setPassword, startAuth, type Auth } from './oauth-helpers.ts';

let db: TestDb; let w: World; let a: Auth;
const PW = 'correct horse battery staple';
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); a = await startAuth(db); await setPassword(a, db, 'cleo', PW); });
afterAll(async () => { await a.close(); await db.drop(); });

const post = (tok: string, body: string) => fetch(`${a.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` }, body });

describe('/mcp with a malformed body', () => {
  it('a body that is not JSON is a client error (400), not a 500 server error', async () => {
    void w;
    const c = await connect(a, 'cleo', PW);
    const r = await post(c.tok.json.access_token, '{"jsonrpc":"2.0", "id": 1, ');
    expect(r.status).toBe(400);
  });
  it('a body over the 1 MB limit is 413, not a 500 server error', async () => {
    const c = await connect(a, 'cleo', PW);
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nyx_search', arguments: { query: 'x'.repeat(1_100_000) } } });
    const r = await post(c.tok.json.access_token, big);
    expect(r.status).toBe(413);
  });
});
