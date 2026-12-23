import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, COMPANY_TEAM, type TestDb, type World } from './helpers.ts';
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

describe('GET /api/imports/places agrees with the POST place check', () => {
  const asks = async (c: Client, id: string | null, kind: string, uid: string) => {
    const place = kind === 'mine' ? 'mine' : kind === 'company' ? 'company' : `team:${id}`;
    const r = await mk(c, `P ${kind} ${uid.slice(0, 4)}`, place);
    if (r.status === 201) await c.del(`/api/imports/${r.json.import.id}`);
    return r.status;
  };
  it('every listed place is accepted and every other place is refused with 403', async () => {
    const other = (await db.admin.query("insert into nyx.teams (name) values ('Elsewhere') returning id")).rows[0].id as string;
    const solo = (await db.admin.query("insert into nyx.teams (name) values ('Solo') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [solo, w.ben]);
    for (const [c, uid] of [[ana, w.ana], [ben, w.ben], [cleo, w.cleo]] as [Client, string][]) {
      const listed = (await c.get('/api/imports/places')).json.places as { kind: string; id: string | null; name: string }[];
      expect(listed[0]).toEqual({ kind: 'mine', id: null, name: 'Mine' });
      const candidates = [{ kind: 'mine', id: null }, { kind: 'company', id: COMPANY_TEAM }, { kind: 'team', id: w.atlas }, { kind: 'team', id: other }, { kind: 'team', id: solo }, { kind: 'team', id: '11111111-1111-1111-1111-111111111111' }];
      for (const p of candidates) {
        const isListed = listed.some((l) => l.kind === p.kind && l.id === p.id);
        expect(await asks(c, p.id, p.kind, uid), `${uid.slice(0, 4)} ${p.kind} ${p.id}`).toBe(isListed ? 201 : 403);
      }
      for (const l of listed) expect(await asks(c, l.id, l.kind, uid)).toBe(201);
    }
    const a = (await ana.get('/api/imports/places')).json.places;
    expect(a.map((p: any) => p.kind)).toEqual(['mine', 'company', 'team']);
    expect(a[2]).toEqual({ kind: 'team', id: w.atlas, name: 'Atlas' });
    expect((await ben.get('/api/imports/places')).json.places.map((p: any) => p.name)).toEqual(['Mine', 'Solo']); // ben is a plain member of Atlas
    expect((await cleo.get('/api/imports/places')).json.places).toEqual([{ kind: 'mine', id: null, name: 'Mine' }]);
  });
});

