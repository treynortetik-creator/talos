// The core's /healthz/live: the features live Nyx depends on, self-tested by the running build. It is the core's Railway healthcheck
// path, so a core built without them (an older commit has no such path: 404) fails its healthcheck and Railway keeps the running one.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './helpers.ts';
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';
import { LIVE_FEATURES, liveFeatures } from '../src/live-features.ts';
import { EDGE_ROUTES_HASH } from '../src/edge.ts';

const A = 'https://relay-a.example.com/oauth/nyx/callback';
const B = 'https://relay-b.example.com/oauth/nyx/callback';
let db: TestDb;
beforeAll(async () => { db = await createTestDb(); });
afterAll(async () => { await db.drop(); });

async function core(relayCallback?: string) {
  const auth = new DevTokenAuth(Buffer.from('k'.repeat(32)));
  const srv = createNyxServer({ pool: db.app, verifier: auth, publicUrl: 'http://127.0.0.1:43940', nodeEnv: 'test', relayCallback });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const get = async (p: string) => { const r = await fetch(base + p); return { status: r.status, json: await r.json() as any }; };
  return { get, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

describe('liveFeatures (the self-test)', () => {
  it('lists both features when the build has them, for one relay, several, or none', () => {
    expect([...LIVE_FEATURES]).toEqual(['claude-com-callback', 'relay-callback-list']);
    expect(liveFeatures(`${A},${B}`, [A, B])).toEqual({ ok: true, features: [...LIVE_FEATURES], missing: [] });
    expect(liveFeatures(` ${A} , ${B} `, [A, B]).ok).toBe(true);
    expect(liveFeatures(A, [A]).ok).toBe(true);
    expect(liveFeatures(undefined, []).ok).toBe(true);
  });
  it('names relay-callback-list missing when a configured relay is not an allowed redirect (the old one-URL parse)', () => {
    // what a build that reads the whole variable as one address ends up with
    const r = liveFeatures(`${A},${B}`, [`${A},${B}`]);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(['relay-callback-list']);
    expect(r.features).toEqual(['claude-com-callback']);
  });
});

describe('/healthz/live on the core', () => {
  it('200 with both features for a comma-separated NYX_RELAY_CALLBACK; /healthz lists them too', async () => {
    const c = await core(`${A},${B}`);
    try {
      const live = await c.get('/healthz/live');
      expect(live.status).toBe(200);
      expect(live.json).toEqual({ ok: true, db: 'up', features: [...LIVE_FEATURES] });
      const h = await c.get('/healthz');
      expect(h.status).toBe(200);
      expect(h.json).toEqual({ ok: true, db: 'up', upload_max: 200 * 1024 * 1024, routes_hash: EDGE_ROUTES_HASH, features: [...LIVE_FEATURES] });
    } finally { await c.close(); }
  });
  it('200 with no relay configured (hosted reads off)', async () => {
    const c = await core();
    try { expect((await c.get('/healthz/live')).status).toBe(200); } finally { await c.close(); }
  });
});
