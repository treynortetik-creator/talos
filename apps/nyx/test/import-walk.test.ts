import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts'
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';

let db: TestDb; let w: World; let api: Api;
let ana: Client; let ben: Client; let cleo: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  api = await startApi(db, { imports: { dir: scratch() } });
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const mk = (c: Client, name: string, place?: string) => uploadZip(c, api, zipOf({ [`${name}.md`]: `# ${name}\nbody ${name}\n` }), place);

describe('GET /api/imports', () => {
  it('lists only the caller\'s imports, newest first, with no page text, and filters by state', async () => {
    const a1 = (await mk(ana, 'A one')).json.import; const a2 = (await mk(ana, 'A two')).json.import; const a3 = (await mk(ana, 'A three')).json.import;
    const b1 = (await mk(ben, 'B one')).json.import;
    expect((await ana.post(`/api/imports/${a1.id}/commit`, {})).status).toBe(200);
    expect((await ana.del(`/api/imports/${a3.id}`)).status).toBe(200);
    const all = await ana.get('/api/imports');
    expect(all.status).toBe(200);
    expect(all.json.imports.map((i: any) => i.id)).toEqual([a3.id, a2.id, a1.id]);
    expect(all.json.imports.map((i: any) => i.id)).not.toContain(b1.id);
    expect(all.text).not.toContain('body A');
    expect(Object.keys(all.json.imports[0]).sort()).toEqual(['committed_at', 'counts', 'created_at', 'expires_at', 'id', 'links', 'place', 'reasons', 'result', 'sections', 'state', 'undo', 'undo_until', 'undone_at']);
    const prev = await ana.get('/api/imports?state=previewed');
    expect(prev.json.imports.map((i: any) => i.id)).toEqual([a2.id]);
    expect((await ana.get('/api/imports?state=done')).json.imports.map((i: any) => i.id)).toEqual([a1.id]);
    expect((await ana.get('/api/imports?state=cancelled')).json.imports.map((i: any) => i.id)).toEqual([a3.id]);
    expect((await ben.get('/api/imports?state=previewed')).json.imports.map((i: any) => i.id)).toEqual([b1.id]);
    expect((await cleo.get('/api/imports')).json.imports).toEqual([]);
    for (const bad of ['nope', 'uploading', 'DONE']) expect((await ana.get(`/api/imports?state=${bad}`)).status).toBe(422);
    await ana.del(`/api/imports/${a2.id}`); await ben.del(`/api/imports/${b1.id}`);
  });
});

