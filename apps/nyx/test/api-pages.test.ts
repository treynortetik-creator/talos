import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, COMPANY_TEAM, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api;
let ana: Client; let ben: Client; let cleo: Client;
let benMine: string; let atlasPage: string; let companyPage: string; let cleoMine: string;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
  benMine = await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben private', one_line: 'mine', body: 'secret body', aliases: ['bp'] });
  cleoMine = await addPage(db, { place: 'mine', owner: w.cleo, title: 'Cleo private', body: 'c' });
  atlasPage = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Refund limits', one_line: 'Who signs off.', body: 'Over 500 needs two.', aliases: ['refund approval'], source: 'Finance meeting', source_date: PAST2 });
  companyPage = await addPage(db, { place: 'company', owner: w.ana, title: 'Refund policy', one_line: 'Company rule.', body: 'Policy.', source: 'Handbook', source_date: PAST });
});
afterAll(async () => { await api.close(); await db.drop(); });

describe('GET /api/pages/:id', () => {
  it('404 is identical for missing and forbidden (page)', async () => {
    const missing = await cleo.get('/api/pages/11111111-1111-4111-8111-111111111111');
    const forbidden = await cleo.get(`/api/pages/${benMine}`);
    const teamForbidden = await cleo.get(`/api/pages/${atlasPage}`);
    for (const r of [forbidden, teamForbidden]) { expect(r.status).toBe(404); expect(r.text).toBe(missing.text); }
    expect(missing.json.error.code).toBe('not_found');
  });
  it('briefs and archived pages are 404', async () => {
    await db.admin.query("insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine',$1,'Morning','brief','arrived')", [w.ben]);
    const b = (await db.admin.query("select id from nyx.pages where title='Morning'")).rows[0].id;
    expect((await ben.get(`/api/pages/${b}`)).status).toBe(404);
    const a = await addPage(db, { place: 'mine', owner: w.ben, title: 'Old one', body: 'x' });
    await db.admin.query("update nyx.pages set status='archived' where id=$1", [a]);
    expect((await ben.get(`/api/pages/${a}`)).status).toBe(404);
  });
});

describe('PUT /api/pages/:id', () => {
  let id: string;
  beforeAll(async () => { id = await addPage(db, { place: 'mine', owner: w.ben, title: 'Edit me', one_line: 'one', body: 'v1' }); });
  it('saves with the right base_version: 200 { page, saved_at }, version up, checked today, a version row', async () => {
    const r = await ben.put(`/api/pages/${id}`, { base_version: 1, body: 'v2', source: { text: 'Chat', link: 'https://example.com/n/1', date: PAST } });
    expect(r.status).toBe(200);
    expect(r.json.saved_at).toMatch(/Z$/);
    expect(r.json.page).toMatchObject({ id, version: 2, body: 'v2', title: 'Edit me', source: { text: 'Chat', link: 'https://example.com/n/1', date: PAST } });
    expect(r.json.page.checked_date).not.toBe(PAST);
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id=$1', [id])).rows[0].n).toBe(2);
    expect((await db.admin.query('select editor from nyx.page_versions where page_id=$1 and version=2', [id])).rows[0].editor).toBe(w.ben);
    expect(r.json.page.updated_by).toEqual({ id: w.ben, display_name: 'Ben', is_me: true });
  });
  it('a stale base_version is 409 version_conflict with current_version and current; nothing is written', async () => {
    const r = await ben.put(`/api/pages/${id}`, { base_version: 1, body: 'lost' });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 2 });
    expect(r.json.error.current).toMatchObject({ id, version: 2, body: 'v2' });
    expect((await db.admin.query('select body from nyx.pages where id=$1', [id])).rows[0].body).toBe('v2');
  });
  it('403 for a team or company page the caller can read; 404 for another person\'s Mine page and unknown ids', async () => {
    expect((await ben.put(`/api/pages/${atlasPage}`, { base_version: 1, body: 'no' })).status).toBe(403);
    expect((await ana.put(`/api/pages/${companyPage}`, { base_version: 1, body: 'no' })).status).toBe(403);
    expect((await cleo.put(`/api/pages/${benMine}`, { base_version: 1, body: 'no' })).status).toBe(404);
    expect((await cleo.put(`/api/pages/${atlasPage}`, { base_version: 1, body: 'no' })).status).toBe(404);
    expect((await ben.put('/api/pages/11111111-1111-4111-8111-111111111111', { base_version: 1 })).status).toBe(404);
  });
});

describe('POST /api/pages (a Mine page)', () => {
  it('201 { page, saved_at }: version 1, owner me, checked today, no review date', async () => {
    const r = await ben.post('/api/pages', { title: 'Weekend cover', one_line: 'Phones.', body: 'Ana Sat.\n', aliases: ['rota'], source: { text: 'Chat', link: 'https://example.com/n/43', date: PAST } });
    expect(r.status).toBe(201);
    expect(r.json.page).toMatchObject({ title: 'Weekend cover', version: 1, aliases: ['rota'], review: null, place: { kind: 'mine' }, owner: { id: w.ben, is_me: true } });
    expect(r.json.page.checked_date).not.toBeNull();
    expect((await ben.get(`/api/pages/${r.json.page.id}`)).status).toBe(200);
    expect((await cleo.get(`/api/pages/${r.json.page.id}`)).status).toBe(404);
  });
});

describe('POST /api/pages/:id/checked', () => {
  it('Mine owner: checked today, review_by about 180 days on, an audit row, NO new version', async () => {
    const id = await addPage(db, { place: 'mine', owner: w.ben, title: 'Still right?', body: 'x', review_by: PAST });
    const r = await ben.post(`/api/pages/${id}/checked`, { base_version: 1 });
    expect(r.status).toBe(200);
    expect(r.json.saved_at).toMatch(/Z$/);
    expect(r.json.page.version).toBe(1);
    expect(r.json.page.body).toBe('x');
    expect(r.json.page.review.status).toBe('ok');
    expect(r.json.page.last_change).toMatchObject({ version: 1, by: { id: w.ben, is_me: true } });
    const row = (await db.admin.query("select checked_date::text c, review_by::text r, (current_date + 180)::text want, current_date::text t, version from nyx.pages where id=$1", [id])).rows[0];
    expect(row.version).toBe(1);
    expect(Math.abs(Date.parse(row.c) - Date.parse(row.t))).toBeLessThanOrEqual(86_400_000);
    expect(Math.abs(Date.parse(row.r) - Date.parse(row.want))).toBeLessThanOrEqual(86_400_000); // the person's zone may differ by a day from the database's
    expect((await db.admin.query('select count(*)::int n from nyx.page_versions where page_id=$1', [id])).rows[0].n).toBe(1);
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action='check' and page_id=$1", [id])).rows[0].n).toBe(1);
  });
});

describe('GET /api/places/:id/pages', () => {
  let lw: World; let lapi: Api; let lben: Client; let lcleo: Client;
  beforeAll(async () => {
    // own database so the counts are exact
    const d = await createTestDb(); lw = await seedWorld(d); lapi = await startApi(d);
    (lapi as any).db = d;
    lben = await new Client(lapi).signIn('ben'); lcleo = await new Client(lapi).signIn('cleo');
    const mk = (title: string, o: object = {}) => addPage(d, { place: 'team', owner: lw.ana, team: lw.atlas, title, body: `${title} body about kilns`, ...o });
    await mk('Alpha', { review_by: PAST }); await mk('Bravo', { owner: lw.ben, review_by: PAST2 });
    for (const t of ['Charlie', 'Delta', 'Echo', 'Foxtrot']) await mk(t);
    await d.admin.query("update nyx.pages set section='Phones' where title in ('Alpha','Bravo')");
    await addPage(d, { place: 'mine', owner: lw.ben, title: 'Mine one', body: 'x' });
    await d.admin.query("insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine',$1,'Brief','brief','arrived')", [lw.ben]);
  });
  afterAll(async () => { await lapi.close(); await (lapi as any).db.drop(); });
  it('404 for a team the caller is not in is identical to an unknown or malformed id', async () => {
    const missing = await lcleo.get('/api/places/11111111-1111-4111-8111-111111111111/pages');
    for (const p of [`/api/places/${lw.atlas}/pages`, '/api/places/not-a-uuid/pages']) {
      const r = await lcleo.get(p); expect(r.status).toBe(404); expect(r.text).toBe(missing.text);
    }
    expect((await lcleo.get(`/api/places/${COMPANY_TEAM}/pages`)).status).toBe(200);
  });
});
