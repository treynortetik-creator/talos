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

describe('PUT /api/settings', () => {
  it('sets the zone once; me.time_zone_set follows; the answer is the settings', async () => {
    const r = await ben.put('/api/settings', { time_zone: 'America/Chicago' });
    expect(r.status).toBe(200);
    expect(r.json.time_zone).toBe('America/Chicago'); expect(r.json.time_zone_set).toBe(true);
    expect(r.json.brief).toMatchObject({ enabled: false, time: '07:30' }); // off until the person has a scheduled run
    expect(r.json.places.map((p: any) => p.role)).toEqual(['owner', 'member', 'member']);
    const me = (await ben.get('/api/me')).json;
    expect(me.time_zone).toBe('America/Chicago'); expect(me.time_zone_set).toBe(true);
    expect((await ben.get('/api/settings')).json.time_zone).toBe('America/Chicago');
  });
});

describe('GET /api/pages/:id', () => {
  it('a Mine page: owner can edit; open to nobody else', async () => {
    const p = (await ben.get(`/api/pages/${benMine}`)).json;
    expect(p.place).toEqual({ kind: 'mine', id: 'mine', name: 'Mine' });
    expect(p.can).toEqual({ edit: true, propose: false, decide: false, check: true });
    expect(p.deciders).toEqual([]); expect(p.source).toBeNull();
  });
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
  it('a new title keeps the old one as an alias; source: null clears it', async () => {
    const r = await ben.put(`/api/pages/${id}`, { base_version: 2, title: 'Edited', source: null });
    expect(r.json.page.title).toBe('Edited'); expect(r.json.page.aliases).toContain('Edit me'); expect(r.json.page.source).toBeNull();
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
  it('a shared page: owner or curator only; a plain member 403; an outsider 404; stale 409', async () => {
    expect((await ben.post(`/api/pages/${atlasPage}/checked`, { base_version: 1 })).status).toBe(403);
    expect((await cleo.post(`/api/pages/${atlasPage}/checked`, { base_version: 1 })).status).toBe(404);
    const stale = await ana.post(`/api/pages/${atlasPage}/checked`, { base_version: 7 });
    expect(stale.status).toBe(409); expect(stale.json.error).toMatchObject({ code: 'version_conflict', current_version: 1 });
    const ok = await ana.post(`/api/pages/${atlasPage}/checked`, { base_version: 1 });
    expect(ok.status).toBe(200); expect(ok.json.page.version).toBe(1);
    expect(ok.json.page.title).toBe('Refund limits');
    expect(ok.json.page.last_change.by).toEqual({ id: w.ana, display_name: 'Ana', is_me: true });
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
  it('team list: documented shape, counts ignore filters, total follows them', async () => {
    const r = await lben.get(`/api/places/${lw.atlas}/pages`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ place: { kind: 'team', id: lw.atlas, name: 'Atlas' }, my_role: 'member', counts: { all: 6, review_due: 2, yours: 1 }, total: 6, next_cursor: null });
    expect(r.json.items.map((i: any) => i.title)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot']);
    expect(r.json.sections).toEqual([{ name: 'Phones', total: 2 }, { name: null, total: 4 }]);
    expect(Object.keys(r.json.items[0]).sort()).toEqual(['checked_date', 'id', 'kind', 'one_line', 'owner', 'place', 'review', 'section', 'title', 'updated_at', 'version']);
    const f = (await lben.get(`/api/places/${lw.atlas}/pages?owner=me`)).json;
    expect(f.items.map((i: any) => i.title)).toEqual(['Bravo']); expect(f.total).toBe(1); expect(f.counts.all).toBe(6);
    const rv = (await lben.get(`/api/places/${lw.atlas}/pages?review=late`)).json;
    expect(rv.items.map((i: any) => i.title)).toEqual(['Alpha', 'Bravo']);
    expect((await lben.get(`/api/places/${lw.atlas}/pages?section=Phones&sort=-title`)).json.items.map((i: any) => i.title)).toEqual(['Bravo', 'Alpha']);
    expect((await lben.get(`/api/places/${lw.atlas}/pages?q=kilns`)).json.total).toBe(6);
    expect((await lben.get(`/api/places/${lw.atlas}/pages?q=zebra`)).json.total).toBe(0);
  });
  it('mine lists only the caller\'s pages, never briefs; my_role is owner', async () => {
    const r = (await lben.get('/api/places/mine/pages')).json;
    expect(r.my_role).toBe('owner'); expect(r.items.map((i: any) => i.title)).toEqual(['Mine one']);
  });
  it('404 for a team the caller is not in is identical to an unknown or malformed id', async () => {
    const missing = await lcleo.get('/api/places/11111111-1111-4111-8111-111111111111/pages');
    for (const p of [`/api/places/${lw.atlas}/pages`, '/api/places/not-a-uuid/pages']) {
      const r = await lcleo.get(p); expect(r.status).toBe(404); expect(r.text).toBe(missing.text);
    }
    expect((await lcleo.get(`/api/places/${COMPANY_TEAM}/pages`)).status).toBe(200);
  });
});

describe('GET /api/start', () => {
  it('precedence: an ask-only person (enabled=false) with a brief made today, on a day off, gets "arrived"', async () => {
    await db.admin.query("insert into nyx.users (handle, display_name) values ('ivy','Ivy')");
    const ivy = await new Client(api).signIn('ivy');
    const iid = (await db.admin.query("select id from nyx.users where handle='ivy'")).rows[0].id;
    const dow = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date().getUTCDay()];
    const off = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].filter((d) => d !== dow);
    await ivy.put('/api/settings', { time_zone: 'UTC', brief: { enabled: false, workdays: off } });
    expect((await ivy.get('/api/start')).json.brief_due).toMatchObject({ status: 'none_yet', has_had_brief: false });
    await db.admin.query("insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine',$1,'Asked for today','brief','arrived')", [iid]);
    const r = (await ivy.get('/api/start')).json;
    expect(r.brief_due).toMatchObject({ status: 'arrived', has_had_brief: true, enabled: false, due_at: null });
    expect(r.latest_brief).toMatchObject({ title: 'Asked for today', is_today: true });
    // the same person with yesterday's brief only: paused, never "due"
    await db.admin.query("update nyx.pages set created_at = now() - interval '2 days' where title = 'Asked for today'");
    expect((await ivy.get('/api/start')).json.brief_due.status).toBe('paused');
    await ivy.put('/api/settings', { brief: { workdays: [...off, dow] } });
    expect((await ivy.get('/api/start')).json.brief_due.status).toBe('paused');
  });
  it('reviews: ana sees ben\'s open proposal, ben does not see his own there but does under suggestions; me.reviews_waiting matches', async () => {
    await db.admin.query(`insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer)
      values ($1,'team',$2,1,'new text','why','src',$3,$4)`, [atlasPage, w.atlas, PAST, w.ben]);
    const a = (await ana.get('/api/start')).json;
    expect(a.reviews.total).toBe(1);
    expect(a.reviews.items[0]).toMatchObject({ kind: 'change', state: 'open', title: 'Refund limits', summary: 'why', proposer: { id: w.ben, is_me: false }, page: { id: atlasPage, title: 'Refund limits' } });
    expect((await ana.get('/api/me')).json.reviews_waiting).toBe(1);
    const b = (await ben.get('/api/start')).json;
    expect(b.reviews.total).toBe(0);
    expect(b.suggestions.items.map((i: any) => i.state)).toContain('open');
  });
});
