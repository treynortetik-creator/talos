import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World, COMPANY_TEAM } from './helpers.ts';
import { SAMPLE, cleanScratch, scratch, uploadFiles, uploadZip, zipOf } from './import-helpers.ts';

let db: TestDb; let w: World; let api: Api; let dir: string;
let ana: Client; let ben: Client; let cleo: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  dir = scratch();
  api = await startApi(db, { imports: { dir } });
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const pages = async (uid: string, place = 'mine') => (await db.admin.query(
  `select id, title, section, version, status, source_id, body from nyx.pages where owner_user = $1 and place = $2 and source_kind = 'wiki' order by source_id`, [uid, place])).rows;
const run = (r: { json: any }) => r.json.import;
const stagedIds = () => (existsSync(dir) ? readdirSync(dir) : []);

describe('upload a zip, preview, commit', () => {
  it('previews during the upload, writes nothing until the commit, and explains every file', async () => {
    const zip = zipOf({
      ...SAMPLE,
      '.obsidian/app.json': '{}', 'img/pic.png': 'not text', 'Empty.md': '',
      'Dup A.md': '# Same title\nfirst\n', 'Dup B.md': '# Same title\nsecond\n',
      'Keys.md': '# Keys\n-----BEGIN RSA PRIV' + 'ATE KEY-----\nMIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxx\n-----END RSA PRIVATE KEY-----\n',
    });
    const r = await uploadZip(ana, api, zip);
    expect(r.status).toBe(201);
    const imp = run(r);
    expect(imp).toMatchObject({ state: 'previewed', place: { kind: 'mine', id: null, name: 'Mine' }, result: null });
    expect(imp.expires_at > imp.created_at).toBe(true);
    // Home, Plan, Budget, Kiln notes, Celadon are importable; Dup A and Dup B share a title: both come in, Dup B says so
    expect(imp.counts).toEqual({ files: 11, new: 7, changed: 0, same: 0, duplicate: 0, skipped: 3, refused: 1 });
    const c = imp.counts;
    expect(c.new + c.changed + c.same + c.duplicate + c.skipped + c.refused).toBe(c.files);
    expect(Object.fromEntries(imp.reasons.map((x: any) => [x.reason, x.count]))).toEqual({ hidden: 1, not_a_note: 1, empty: 1, same_title: 1, secret: 1 }); // two notes share a title: both are imported, the second says so
    expect(imp.sections).toEqual([{ name: 'Glaze', count: 1 }, { name: 'Projects / Atlas', count: 2 }]);
    // links: Home->Kiln notes, Home->Not written yet, Plan->Studio home, Budget->Atlas plan, Celadon->Home
    expect(imp.links).toEqual({ total: 5, resolved: 4, unresolved: 1, ambiguous: 0 });
    expect(await pages(w.ana)).toHaveLength(0); // a preview writes nothing
    expect(Object.keys(imp).sort()).toEqual(['committed_at', 'counts', 'created_at', 'expires_at', 'id', 'links', 'place', 'reasons', 'result', 'sections', 'state', 'undo', 'undo_until', 'undone_at']);

    const g = await ana.get(`/api/imports/${imp.id}`);
    expect(g.status).toBe(200); expect(run(g)).toEqual(imp);
    const items = await ana.get(`/api/imports/${imp.id}/items?action=skipped`);
    expect(items.json.items.map((i: any) => [i.path, i.reason]).sort()).toEqual([['.obsidian/app.json', 'hidden'], ['Empty.md', 'empty'], ['img/pic.png', 'not_a_note']]);
    expect(items.json.items[0]).toEqual(expect.objectContaining({ title: null, section: null, page_id: null }));
    const dups = await ana.get(`/api/imports/${imp.id}/items?action=duplicate`);
    expect(dups.json.items).toEqual([]);
    const shared = (await ana.get(`/api/imports/${imp.id}/items?action=new`)).json.items.filter((i: any) => i.reason === 'same_title');
    expect(shared).toEqual([{ path: 'Dup B.md', title: 'Same title', action: 'new', reason: 'same_title', section: null, page_id: null }]);
    expect(JSON.stringify(items.json) + JSON.stringify(dups.json)).not.toContain('PRIVATE KEY');
    const refused = await ana.get(`/api/imports/${imp.id}/items?action=refused`);
    expect(refused.json.items).toEqual([{ path: 'Keys.md', title: null, action: 'refused', reason: 'secret', section: null, page_id: null, secret: [{ line: 2, kind: 'private key block' }] }]);
    const all = await ana.get(`/api/imports/${imp.id}/items?limit=4`);
    expect(all.json.items).toHaveLength(4); expect(all.json.next_cursor).toBeTruthy();
    const next = await ana.get(`/api/imports/${imp.id}/items?limit=4&cursor=${all.json.next_cursor}`);
    expect(next.json.items.map((i: any) => i.path)).not.toContain(all.json.items[0].path);
    expect((await ana.get(`/api/imports/${imp.id}/items?limit=4&cursor=bad`)).status).toBe(400);

    const done = await ana.post(`/api/imports/${imp.id}/commit`);
    expect(done.status).toBe(200);
    expect(run(done)).toMatchObject({ state: 'done', result: { created: 7, updated: 0, unchanged: 0, skipped: 3, refused: 1, archived_left_alone: 0, links_resolved: 4, links_unresolved: 1 } });
    const rows = await pages(w.ana);
    expect(rows).toHaveLength(7);
    const plan = rows.find((p) => p.source_id === 'upload/Projects/Atlas/Plan.md')!;
    expect(plan).toMatchObject({ title: 'Atlas plan', section: 'Projects / Atlas', version: 1, status: 'current' });
    expect(rows.find((p) => p.source_id === 'upload/Home.md')!.section).toBeNull();
    expect(rows.find((p) => p.source_id === 'upload/Dup A.md')).toBeTruthy();
    expect(rows.find((p) => p.source_id === 'upload/Dup B.md')).toBeTruthy(); // same title, different path: imported too
    const hist = await db.admin.query('select kind, via from nyx.page_versions where page_id = $1', [plan.id]);
    expect(hist.rows).toEqual([{ kind: 'import', via: 'import' }]);
    expect(stagedIds()).not.toContain(imp.id); // the staged files are gone after the commit
  });

  it('commit twice is the same run and changes nothing; a repeat of the upload is all "same"', async () => {
    const files = { 'a/One.md': '# One\nfirst\n', 'a/Two.md': '# Two\nsecond [[One]]\n', 'Three.md': '# Three\n' };
    const first = run(await uploadZip(ben, api, zipOf(files)));
    const c1 = await ben.post(`/api/imports/${first.id}/commit`);
    expect(run(c1).result).toMatchObject({ created: 3 });
    const before = await pages(w.ben);
    const c2 = await ben.post(`/api/imports/${first.id}/commit`);
    expect(c2.status).toBe(200); expect(run(c2)).toEqual(run(c1));
    expect(await pages(w.ben)).toEqual(before);

    const again = run(await uploadZip(ben, api, zipOf(files)));
    expect(again.counts).toMatchObject({ files: 3, new: 0, changed: 0, same: 3 });
    const c3 = run(await ben.post(`/api/imports/${again.id}/commit`));
    expect(c3.result).toMatchObject({ created: 0, updated: 0, unchanged: 3 });
    expect(await pages(w.ben)).toEqual(before); // nothing duplicated, no new versions

    // one file changes: it becomes a new version of the same page (kind import); an archived page is left alone
    const archivedId = before.find((p) => p.source_id === 'upload/Three.md')!.id;
    await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [archivedId]);
    const changed = run(await uploadZip(ben, api, zipOf({ ...files, 'a/One.md': '# One\nsecond draft\n', 'Three.md': '# Three\nchanged too\n' })));
    expect(changed.counts).toMatchObject({ new: 0, changed: 1, same: 1, skipped: 1 });
    expect(changed.reasons).toEqual([{ reason: 'archived', count: 1 }]);
    const done = run(await ben.post(`/api/imports/${changed.id}/commit`));
    expect(done.result).toMatchObject({ created: 0, updated: 1, unchanged: 1, archived_left_alone: 1 });
    const after = await pages(w.ben);
    expect(after).toHaveLength(3);
    const one = after.find((p) => p.source_id === 'upload/a/One.md')!;
    expect(one.version).toBe(2); expect(one.body).toContain('second draft');
    expect((await db.admin.query('select kind, via from nyx.page_versions where page_id = $1 order by version', [one.id])).rows).toEqual([{ kind: 'import', via: 'import' }, { kind: 'import', via: 'import' }]);
    expect(after.find((p) => p.source_id === 'upload/Three.md')).toMatchObject({ status: 'archived', version: archivedId ? after.find((p) => p.id === archivedId)!.version : 0 });
    expect(after.find((p) => p.id === archivedId)!.body).not.toContain('changed too');
  });

  it('a folder through the form: each part carries its relative path; one top-level folder is not part of the path', async () => {
    const r = await uploadFiles(cleo, api, { 'MyWiki/Notes/Alpha.md': '# Alpha\n', 'MyWiki/Beta.md': '# Beta\n', 'MyWiki/.hidden/x.md': 'x', 'MyWiki/pic.jpg': 'x' });
    expect(r.status).toBe(201);
    expect(run(r).counts).toEqual({ files: 4, new: 2, changed: 0, same: 0, duplicate: 0, skipped: 2, refused: 0 });
    expect(run(r).sections).toEqual([{ name: 'Notes', count: 1 }]);
    const items = (await cleo.get(`/api/imports/${run(r).id}/items?action=new`)).json.items.map((i: any) => i.path).sort();
    expect(items).toEqual(['Beta.md', 'Notes/Alpha.md']);
    await cleo.post(`/api/imports/${run(r).id}/commit`);
    expect((await pages(w.cleo)).map((p) => p.source_id)).toEqual(['upload/Beta.md', 'upload/Notes/Alpha.md']);
    // the same notes again, picked from a folder with a different name, are the same pages
    const again = run(await uploadFiles(cleo, api, { 'Renamed/Notes/Alpha.md': '# Alpha\n', 'Renamed/Beta.md': '# Beta\n' }));
    expect(again.counts).toMatchObject({ new: 0, same: 2 });
  });

  it('a picked folder always loses its own name, whatever else is in it, so a later upload with a top-level file adds nothing twice; a zip is never stripped', async () => {
    const uid = (await db.admin.query("insert into nyx.users (handle, display_name) values ('dora', 'Dora') returning id")).rows[0].id;
    const dora = await new Client(api).signIn('dora');
    const a = run(await uploadFiles(dora, api, { 'Wiki/Projects/Alpha.md': '# Alpha\n', 'Wiki/Projects/Beta.md': '# Beta\n' }));
    expect(a.sections).toEqual([{ name: 'Projects', count: 2 }]);
    await dora.post(`/api/imports/${a.id}/commit`);
    const b = run(await uploadFiles(dora, api, { 'Wiki/Projects/Alpha.md': '# Alpha\n', 'Wiki/Projects/Beta.md': '# Beta\n', 'Wiki/Home.md': '# Home\n' }));
    expect(b.counts).toMatchObject({ new: 1, same: 2 });
    expect(run(await dora.post(`/api/imports/${b.id}/commit`)).result).toMatchObject({ created: 1, unchanged: 2 });
    expect((await pages(uid)).map((p) => p.source_id)).toEqual(['upload/Home.md', 'upload/Projects/Alpha.md', 'upload/Projects/Beta.md']);
    // the same notes zipped from the folder's parent keep the folder in their path (a zip is never stripped), and zipped from inside they do not
    const z = run(await uploadZip(dora, api, zipOf({ 'Wiki/Projects/Alpha.md': '# Alpha\n' })));
    expect(z.sections).toEqual([{ name: 'Wiki / Projects', count: 1 }]);
    expect((await dora.get(`/api/imports/${z.id}/items`)).json.items[0]).toMatchObject({ path: 'Wiki/Projects/Alpha.md' });
    const inside = run(await uploadZip(dora, api, zipOf({ 'Projects/Alpha.md': '# Alpha\n', 'Home.md': '# Home\n' })));
    expect(inside.counts).toMatchObject({ same: 2, new: 0 });
    await dora.del(`/api/imports/${z.id}`); await dora.del(`/api/imports/${inside.id}`);
  });
  it('cancel deletes the staged files and the import cannot be committed', async () => {
    const r = run(await uploadZip(cleo, api, zipOf({ 'Cancel me.md': '# Cancel me\n' })));
    expect(stagedIds()).toContain(r.id);
    const d = await cleo.del(`/api/imports/${r.id}`);
    expect(d.status).toBe(200); expect(run(d).state).toBe('cancelled');
    expect(stagedIds()).not.toContain(r.id);
    expect((await cleo.del(`/api/imports/${r.id}`)).json.import.state).toBe('cancelled');
    expect((await cleo.post(`/api/imports/${r.id}/commit`)).status).toBe(409);
    expect((await cleo.get(`/api/imports/${r.id}`)).json.import.state).toBe('cancelled');
  });
});

describe('places and rights', () => {
  it('a team or the company needs a curator; a member, an outsider and a made-up team are refused', async () => {
    const z = zipOf({ 'Team page.md': '# Team page\n' });
    for (const [who, place] of [[ben, `team:${w.atlas}`], [cleo, `team:${w.atlas}`], [ben, 'company'], [cleo, 'company'], [ana, 'team:11111111-1111-4111-8111-111111111111']] as const) {
      const r = await uploadZip(who, api, z, place);
      expect(r.status, place).toBe(403);
      expect(r.json.error.code).toBe('not_yours');
    }
    expect((await uploadZip(ana, api, z, 'nonsense')).status).toBe(422);
    expect((await uploadZip(ana, api, z, `team:${COMPANY_TEAM}`)).status).toBe(422);
  });
  it('a curator imports into the team: pages belong to the place, with sections; a repeat changes nothing; the team can read them', async () => {
    const files = { 'Ops/Opening.md': '# Opening hours\nNine to five.\n', 'Ops/Closing.md': '# Closing\nFive.\n', 'Top.md': '# Top\n' };
    const r = run(await uploadZip(ana, api, zipOf(files), `team:${w.atlas}`));
    expect(r.place).toEqual({ kind: 'team', id: w.atlas, name: 'Atlas' });
    expect(r.counts).toMatchObject({ new: 3 });
    const done = run(await ana.post(`/api/imports/${r.id}/commit`));
    expect(done.result).toMatchObject({ created: 3 });
    const rows = (await db.admin.query("select title, section, place, team_id, owner_user, version, source, source_date from nyx.pages where team_id = $1 and source_kind = 'wiki' order by title", [w.atlas])).rows;
    expect(rows.map((p) => [p.title, p.section, p.place])).toEqual([['Closing', 'Ops', 'team'], ['Opening hours', 'Ops', 'team'], ['Top', null, 'team']]);
    expect(rows.every((p) => p.owner_user === w.ana && p.version === 1 && p.source && p.source_date)).toBe(true);
    expect((await db.admin.query("select kind, via from nyx.page_versions v join nyx.pages p on p.id = v.page_id where p.team_id = $1 and p.source_kind = 'wiki'", [w.atlas])).rows).toEqual([{ kind: 'import', via: 'import' }, { kind: 'import', via: 'import' }, { kind: 'import', via: 'import' }]);
    // a team member reads them through the normal route
    const page = (await db.admin.query("select id from nyx.pages where title = 'Closing' and team_id = $1", [w.atlas])).rows[0].id;
    expect((await ben.get(`/api/pages/${page}`)).status).toBe(200);
    expect((await cleo.get(`/api/pages/${page}`)).status).toBe(404);
    const again = run(await uploadZip(ana, api, zipOf(files), `team:${w.atlas}`));
    expect(again.counts).toMatchObject({ new: 0, same: 3 });
    expect(run(await ana.post(`/api/imports/${again.id}/commit`)).result).toMatchObject({ created: 0, updated: 0, unchanged: 3 });
    // a changed file updates the team page (version 2, kind import)
    const ch = run(await uploadZip(ana, api, zipOf({ ...files, 'Ops/Closing.md': '# Closing\nSix.\n' }), `team:${w.atlas}`));
    expect(ch.counts).toMatchObject({ changed: 1, same: 2 });
    expect(run(await ana.post(`/api/imports/${ch.id}/commit`)).result).toMatchObject({ updated: 1, skipped: 0 });
    expect((await db.admin.query("select version, body from nyx.pages where id = $1", [page])).rows[0]).toMatchObject({ version: 2 });
    expect((await db.admin.query('select kind from nyx.page_versions where page_id = $1 and version = 2', [page])).rows[0].kind).toBe('import');
  });
  it('the company: a curator there only', async () => {
    const r = await uploadZip(ana, api, zipOf({ 'Handbook/Welcome.md': '# Welcome\nhello\n', 'Index.md': '# Index\n' }), 'company');
    expect(r.status).toBe(201);
    expect(run(r).place).toMatchObject({ kind: 'company', id: COMPANY_TEAM });
    expect(run(await ana.post(`/api/imports/${run(r).id}/commit`)).result).toMatchObject({ created: 2 });
    expect((await db.admin.query("select section, place from nyx.pages where place = 'company' and source_kind = 'wiki' order by title")).rows).toEqual([{ section: null, place: 'company' }, { section: 'Handbook', place: 'company' }]);
  });
  it('a shared place without the rights: the commit of a run whose curator right was taken away writes nothing', async () => {
    const r = run(await uploadZip(ana, api, zipOf({ 'Late.md': '# Late page\n' }), `team:${w.atlas}`));
    await db.admin.query('update nyx.team_members set curator = false where team_id = $1 and user_id = $2', [w.atlas, w.ana]);
    try {
      const c = await ana.post(`/api/imports/${r.id}/commit`);
      expect(c.status).toBe(200);
      expect(run(c).result).toMatchObject({ created: 0 }); // the database refused every write
      expect((await db.admin.query("select 1 from nyx.pages where title = 'Late page'")).rows).toHaveLength(0);
    } finally {
      await db.admin.query('update nyx.team_members set curator = true where team_id = $1 and user_id = $2', [w.atlas, w.ana]);
    }
  });
});

describe("one person's import is another's 404", () => {
  it('get, items, commit and cancel all say not found, and nothing is written or removed', async () => {
    const r = run(await uploadZip(ana, api, zipOf({ 'Mine only.md': '# Mine only\n' })));
    for (const [m, p] of [['GET', ''], ['GET', '/items'], ['POST', '/commit'], ['DELETE', '']] as const) {
      const x = await ben.req(m, `/api/imports/${r.id}${p}`, m === 'POST' ? {} : undefined);
      expect(x.status, `${m} ${p}`).toBe(404);
      expect(x.json.error.code).toBe('not_found');
      expect(x.text).not.toContain('Mine only');
    }
    expect((await ana.get(`/api/imports/${r.id}`)).json.import.state).toBe('previewed');
    expect(stagedIds()).toContain(r.id);
    expect((await ben.get('/api/imports/not-a-uuid')).status).toBe(404);
  });
  it('needs a session and the Origin check, like the rest of /api', async () => {
    const z = zipOf({ 'x.md': '# x\n' });
    const anon = new Client(api);
    expect((await uploadZip(anon, api, z)).status).toBe(401);
    expect((await uploadZip(ana, api, z, undefined).then(() => import('./import-helpers.ts').then((m) => m.postMultipart(ana, api, '/api/imports', [{ name: 'zip', filename: 'a.zip', data: z }], { origin: 'http://evil.example' })))).status).toBe(403);
    expect((await anon.get('/api/imports/00000000-0000-4000-8000-000000000000')).status).toBe(401);
  });
});
