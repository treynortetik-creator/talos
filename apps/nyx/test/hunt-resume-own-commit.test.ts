// Proof: the stuck-commit sweep takes over a commit that THIS server is still running, so two runs of one import write at once.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Client, startApi } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { cleanScratch(); await db.drop(); });

const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`F/Note ${i}.md`, `# Note ${i}\nbody ${i}\n`]));

it('a commit still running in this server is not taken over by its own stuck-commit sweep when one batch is slow', async () => {
  const dir = scratch();
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let chunks = 0;
  const a = await startApi(db, { imports: { dir, afterChunk: async (_id, n) => { chunks++; if (n === 0) await gate; } } });
  try {
    const c = await new Client(a).signIn('ben');
    const imp = (await uploadZip(c, a, zipOf(many(120)))).json.import;
    expect(imp.counts.new).toBe(120);
    const p = c.post(`/api/imports/${imp.id}/commit`);
    await vi.waitFor(() => expect(chunks).toBe(1), { timeout: 10000 });
    // the first batch is slow (a big page set, a busy database, a plan waiting for a worker slot): 3 minutes pass without a heartbeat
    await db.admin.query("update nyx.imports set heartbeat_at = now() - interval '3 minutes' where id = $1", [imp.id]);
    // the 2-minute timer of the SAME server fires; it knows this run is in flight (inflight map) and must leave it alone
    const tookP = a.srv.imports.resumeStuck(120);
    await new Promise((res) => setTimeout(res, 1500));
    release();
    const r = await p;
    const took = await tookP;
    expect(took).toBe(0);
    expect(chunks).toBe(3); // 120 notes = 3 batches of 50, written once
    expect(r.status).toBe(200);
    expect(r.json.import.result.created).toBe(120);
    void w;
  } finally { release(); await a.close(); }
});
