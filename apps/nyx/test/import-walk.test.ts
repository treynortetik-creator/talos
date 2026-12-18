import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, COMPANY_TEAM, type TestDb, type World } from './helpers.ts';
import { cleanScratch, postMultipart, scratch, uploadZip, zipOf } from './import-helpers.ts';
import { importE2eZip } from '../scripts/import-e2e-zip.ts';
import { devBlankBudget } from '../src/imports.ts';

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
  it('leaves out expired runs unless asked, and is capped at 20', async () => {
    const c = await new Client(api).signIn('ben');
    await db.admin.query("delete from nyx.imports where user_id = $1", [w.ben]);
    for (let i = 0; i < 24; i++) await db.admin.query("insert into nyx.imports (user_id, place, state, created_at, summary) values ($1, 'mine', $2, now() - make_interval(mins => $3), '{}')", [w.ben, i < 3 ? 'expired' : 'done', i]);
    const all = (await c.get('/api/imports')).json.imports;
    expect(all).toHaveLength(20);
    expect(all.every((i: any) => i.state === 'done')).toBe(true);
    expect((await c.get('/api/imports?state=expired')).json.imports).toHaveLength(3);
    await db.admin.query("delete from nyx.imports where user_id = $1", [w.ben]);
  });
  it('needs a signed-in person', async () => {
    const r = await fetch(`${api.base}/api/imports`);
    expect(r.status).toBe(401);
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

describe('NYX_IMPORT_BLANK_BUDGET_MS', () => {
  it('is honoured only in dev (NYX_DEV=1) or tests, and never in production', () => {
    const e = (o: Record<string, string>) => devBlankBudget({ NYX_IMPORT_BLANK_BUDGET_MS: '1', ...o });
    expect(e({ NODE_ENV: 'test' })).toEqual({ maxChecks: 50 });
    expect(e({ NYX_DEV: '1' })).toEqual({ maxChecks: 50 });
    expect(e({ NODE_ENV: 'production' })).toBeUndefined();
    expect(e({ NODE_ENV: 'production', NYX_DEV: '1' })).toBeUndefined();
    expect(e({})).toBeUndefined(); // neither dev nor a test
    expect(devBlankBudget({ NODE_ENV: 'test' })).toBeUndefined(); // not set
    expect(devBlankBudget({ NODE_ENV: 'test', NYX_IMPORT_BLANK_BUDGET_MS: 'soon' })).toBeUndefined();
  });
});

describe('the e2e fixture wiki', () => {
  it('without the dev budget the noisy note is blanked, so it is refused as a password line and can be released', async () => {
    const imp = (await uploadZip(ana, api, importE2eZip())).json.import;
    const refused = (await ana.get(`/api/imports/${imp.id}/items?action=refused`)).json.items;
    expect(refused.find((i: any) => i.path === 'Noisy log.md').secret.at(-1).kind).toBe('password line');
    expect((await ana.post(`/api/imports/${imp.id}/release`, { paths: ['Noisy log.md'] })).status).toBe(200);
    await ana.del(`/api/imports/${imp.id}`);
  });
  it('imports with exact counts and the three refused kinds (the e2e run sets NYX_IMPORT_BLANK_BUDGET_MS=1)', async () => {
    process.env.NYX_IMPORT_BLANK_BUDGET_MS = '1';
    let r;
    try { r = await uploadZip(ana, api, importE2eZip()); } finally { delete process.env.NYX_IMPORT_BLANK_BUDGET_MS; }
    expect(r.status).toBe(201);
    const imp = r.json.import;
    expect(imp.state).toBe('previewed');
    expect(imp.counts).toEqual({ files: 11, new: 6, changed: 0, same: 0, duplicate: 0, skipped: 2, refused: 3 });
    expect(Object.fromEntries(imp.reasons.map((x: any) => [x.reason, x.count]))).toEqual({ hidden: 1, not_a_note: 1, same_title: 1, secret: 3 });
    expect(imp.sections).toEqual([{ name: 'Archive', count: 1 }, { name: 'Studio', count: 1 }, { name: 'Studio / Firing', count: 1 }, { name: 'Studio / Glaze', count: 1 }]);
    expect(imp.links).toEqual({ total: 6, resolved: 4, unresolved: 1, ambiguous: 1 }); // [[Open house plan]] is unresolved; [[Firing log]] names two notes
    const skipped = (await ana.get(`/api/imports/${imp.id}/items?action=skipped`)).json.items.map((i: any) => [i.path, i.reason]);
    expect(skipped).toEqual([['.obsidian/app.json', 'hidden'], ['img.png', 'not_a_note']]);
    const refused = (await ana.get(`/api/imports/${imp.id}/items?action=refused`)).json.items;
    expect(refused.map((i: any) => [i.path, i.secret.at(-1).kind])).toEqual([
      ['Deploy sk' + '-QQQQQQQQQQQQQQQQQQQQQQQQQQ0123.md', 'secret in the file name'],
      ['Noisy log.md', 'still looks secret after blanking'],
      ['Wifi.md', 'password line'],
    ]);
    // blanking fixes only the first: it is released, the other two cannot be
    expect((await ana.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md'] })).status).toBe(200);
    for (const bad of ['Deploy sk' + '-QQQQQQQQQQQQQQQQQQQQQQQQQQ0123.md', 'Noisy log.md']) expect((await ana.post(`/api/imports/${imp.id}/release`, { paths: [bad] })).status).toBe(422);
    const after = (await ana.get(`/api/imports/${imp.id}`)).json.import;
    expect(after.counts).toEqual({ files: 11, new: 7, changed: 0, same: 0, duplicate: 0, skipped: 2, refused: 2 });
    await ana.del(`/api/imports/${imp.id}`);
  });
});
