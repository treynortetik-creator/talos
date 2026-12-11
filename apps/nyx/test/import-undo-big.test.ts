// A large changed import can be undone (it used to time out at 5 s), and a stop in the middle plus a retry ends exactly as one go.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';

let db: TestDb; let w: World; let api: Api; let ana: Client;
const hook: { die?: boolean; max: number } = { max: 0 };
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  api = await startApi(db, { imports: { dir: scratch(), onUndoBatch: (i) => { hook.max = Math.max(hook.max, i.batch); if (hook.die && i.batch === 3) { hook.die = false; return 'die'; } } } });
  ana = await new Client(api).signIn('ana');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const N = 1000;
describe('undo of 1,000 changed notes of about 60 KB each', () => {
  it('finishes; a stop after two batches and a retry gives the same end state, each page restored once', async () => {
    const WORDS = 'clay kiln glaze wheel trim bisque cone slip wedge throw fire studio shelf mug bowl plate vase rim foot handle spout lid'.split(' ');
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    const pad = () => { const out: string[] = []; for (let k = 0; k < 9000; k++) { out.push(WORDS[rnd() % WORDS.length]); if (k % 12 === 11) out.push('.\n'); } return out.join(' '); };
    const pads = Array.from({ length: N }, pad);
    const mk = (v: number) => { const f: Record<string, string> = {}; for (let i = 0; i < N; i++) f[`Big/C${String(i).padStart(4, '0')}.md`] = `# Chg ${i}\nTake ${v}. ${pads[i]}\n`; return f; };
    const commit = async (v: number) => {
      const up = await uploadZip(ana, api, zipOf(mk(v)));
      expect(up.status, up.text).toBe(201);
      const cm = await ana.post(`/api/imports/${up.json.import.id}/commit`, {});
      expect(cm.status, cm.text).toBe(200);
      return cm.json.import;
    };
    await commit(1);
    const md5s = (await db.admin.query("select id, md5(body) as m from nyx.pages where owner_user = $1 and source_kind = 'wiki'", [w.ana])).rows;
    expect(md5s).toHaveLength(N);
    const run2 = await commit(2);
    expect(run2.result.updated).toBe(N);
    hook.die = true;
    const t0 = Date.now();
    const stopped = await ana.post(`/api/imports/${run2.id}/undo`, {});
    expect(stopped.status).toBe(503);
    expect((await ana.get(`/api/imports/${run2.id}`)).json.import.undone_at).toBeNull();
    const r = await ana.post(`/api/imports/${run2.id}/undo`, {});
    expect(r.status, r.text).toBe(200);
    console.log('undo ms (two calls)', Date.now() - t0, 'batches', hook.max);
    expect(r.json.undo).toMatchObject({ archived: 0, restored: N, kept_edited: 0 });
    const now = (await db.admin.query("select id, md5(body) as m from nyx.pages where owner_user = $1 and source_kind = 'wiki'", [w.ana])).rows;
    const want = new Map(md5s.map((x) => [x.id, x.m]));
    for (const x of now) expect(x.m).toBe(want.get(x.id));
    const kinds = (await db.admin.query("select page_id, count(*)::int n from nyx.page_versions where kind = 'restore' group by page_id")).rows;
    expect(kinds).toHaveLength(N); for (const k of kinds) expect(k.n).toBe(1);
  }, 900_000);
});
