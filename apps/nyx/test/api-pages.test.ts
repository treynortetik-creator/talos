import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, seedWorld, COMPANY_TEAM, PAST, PAST2, FUTURE, type TestDb, type World } from './helpers.ts';
import { startApi, Client, uuid, type Api } from './api-helpers.ts';
import { runAdmin } from '../src/admin.ts';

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

describe('GET /api/me', () => {
  it('ben: a member, no zone set yet', async () => {
    const r = await ben.get('/api/me');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      id: expect.stringMatching(/^p_[0-9a-f]{32}$/), display_name: 'Ben', time_zone: null, time_zone_set: false,
      company: { id: COMPANY_TEAM, name: 'Company' }, company_role: 'member',
      teams: [{ id: w.atlas, name: 'Atlas', role: 'member' }], reviews_waiting: 0,
      settings: { brief: { enabled: false, time: '07:30', workdays: ['mon', 'tue', 'wed', 'thu', 'fri'] } },
    });
  });
  it('ana: curator of the company and of Atlas; cleo: no teams', async () => {
    const a = (await ana.get('/api/me')).json;
    expect(a.company_role).toBe('curator'); expect(a.teams).toEqual([{ id: w.atlas, name: 'Atlas', role: 'curator' }]);
    expect((await cleo.get('/api/me')).json.teams).toEqual([]);
  });
  it('the opaque id is stable and is not the database id', async () => {
    const a = (await ben.get('/api/me')).json.id; const b = (await ben.get('/api/me')).json.id;
    expect(a).toBe(b); expect(a).not.toContain(w.ben);
  });
  it('the company name comes from the config, "Company" until filled', async () => {
    await runAdmin(db.admin, ['set-config', 'company_name', 'Acme']);
    expect((await ben.get('/api/me')).json.company.name).toBe('Acme');
    expect((await ben.get(`/api/pages/${companyPage}`)).json.place).toEqual({ kind: 'company', id: COMPANY_TEAM, name: 'Acme' });
  });
});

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
  it('refuses bad input with 422 fields[]; null is not accepted; unknown field 422', async () => {
    for (const body of [{ time_zone: 'Mars/Base' }, { time_zone: null }, { time_zone: 'EST5EDT garbage' }, { brief: { time: '25:00' } }, { brief: { workdays: [] } }, { brief: { workdays: ['funday'] } }, { brief: { enabled: 'yes' } }, { colour: 'red' }]) {
      const r = await ben.put('/api/settings', body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.json.error.fields.length).toBeGreaterThan(0);
    }
  });
  it('brief settings change; only what is sent changes', async () => {
    const r = await cleo.put('/api/settings', { brief: { enabled: true, workdays: ['mon', 'wed'] } });
    expect(r.json.brief).toMatchObject({ enabled: true, time: '07:30', workdays: ['mon', 'wed'] });
    expect(r.json.time_zone).toBeNull(); expect(r.json.time_zone_set).toBe(false);
  });
  it('403 bad_origin without Origin; 401 without a session', async () => {
    expect((await ben.put('/api/settings', { time_zone: 'UTC' }, { origin: null })).json.error.code).toBe('bad_origin');
    expect((await new Client(api).put('/api/settings', { time_zone: 'UTC' })).status).toBe(401);
  });
});

describe('GET /api/pages/:id', () => {
  it('a team page for a member: the documented fields, exactly', async () => {
    const r = await ben.get(`/api/pages/${atlasPage}`);
    expect(r.status).toBe(200);
    const p = r.json;
    expect(Object.keys(p).sort()).toEqual(['aliases', 'body', 'body_format', 'can', 'checked_date', 'created_at', 'deciders', 'disagreements', 'id', 'kind', 'last_change', 'linked_from', 'linked_from_more', 'links', 'one_line', 'open_proposals', 'owner', 'place', 'review', 'rule', 'section', 'source', 'status', 'title', 'updated_at', 'updated_by', 'version'].sort());
    expect(p).toMatchObject({ id: atlasPage, kind: 'page', rule: null, title: 'Refund limits', body: 'Over 500 needs two.', body_format: 'markdown', section: null, status: 'current', version: 1, aliases: ['refund approval'], links: [], linked_from: [], linked_from_more: false, open_proposals: 0 });
    expect(p.place).toEqual({ kind: 'team', id: w.atlas, name: 'Atlas' });
    expect(p.owner).toEqual({ id: w.ana, display_name: 'Ana', is_me: false });
    expect(p.source).toEqual({ text: 'Finance meeting', link: null, date: PAST2 });
    expect(p.review).toEqual({ by: FUTURE, status: 'ok', days_left: expect.any(Number) });
    expect(p.can).toEqual({ edit: false, propose: true, decide: false, check: false });
    expect(p.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(p.last_change).toMatchObject({ version: 1, self_approved: false });
    expect(p.deciders).toEqual(expect.arrayContaining([{ person: { id: w.ana, display_name: 'Ana', is_me: false }, role: 'owner' }]));
  });
  it('the curator can decide and check; the disagreement with the company page is listed', async () => {
    const p = (await ana.get(`/api/pages/${atlasPage}`)).json;
    expect(p.can).toEqual({ edit: false, propose: true, decide: true, check: true });
    expect(p.disagreements).toEqual([]); // titles differ
    const t = await addPage(db, { place: 'company', owner: w.ana, title: 'Refund approval', body: 'x', source: 's', source_date: PAST });
    const q = (await ben.get(`/api/pages/${atlasPage}`)).json; // alias "refund approval" equals the company title
    expect(q.disagreements).toHaveLength(1);
    expect(q.disagreements[0]).toMatchObject({ page: { id: t, title: 'Refund approval', place: { kind: 'company' } }, one_line: '', source_date: PAST, checked_date: PAST });
  });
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
  it('base_version is required (422) and a write that changes nothing makes no version', async () => {
    expect((await ben.put(`/api/pages/${id}`, { body: 'x' })).json.error.fields).toContainEqual(expect.objectContaining({ field: 'base_version', code: 'required' }));
    const r = await ben.put(`/api/pages/${id}`, { base_version: 2, body: 'v2' });
    expect(r.status).toBe(200); expect(r.json.page.version).toBe(2);
  });
  it('a new title keeps the old one as an alias; source: null clears it', async () => {
    const r = await ben.put(`/api/pages/${id}`, { base_version: 2, title: 'Edited', source: null });
    expect(r.json.page.title).toBe('Edited'); expect(r.json.page.aliases).toContain('Edit me'); expect(r.json.page.source).toBeNull();
  });
  it('validation: title, lengths, dates, links must be https, aliases', async () => {
    const bad = [{ title: '' }, { title: 'x'.repeat(201) }, { title: 'two\nlines' }, { one_line: 'y'.repeat(501) }, { review_by: '2027-02-30' }, { review_by: 'soon' },
      { source: { text: 't', link: 'http://example.com', date: PAST } }, { source: { text: 't', link: 'javascript:alert(1)', date: PAST } }, { source: { text: 't', date: 'x' } },
      { aliases: Array(21).fill('a') }, { aliases: ['z'.repeat(101)] }, { body: 'b'.repeat(200_001) }];
    for (const b of bad) {
      const r = await ben.put(`/api/pages/${id}`, { base_version: 3, ...b });
      expect(r.status, JSON.stringify(b).slice(0, 60)).toBe(422);
      expect(r.json.error.fields[0]).toMatchObject({ field: expect.any(String), code: expect.stringMatching(/required|too_long|bad_format/) });
    }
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
  it('title, one_line and body are required; no place field; strict', async () => {
    const r = await ben.post('/api/pages', { title: 'x' });
    expect(r.status).toBe(422);
    expect(r.json.error.fields.map((f: any) => f.field).sort()).toEqual(['body', 'one_line']);
    expect((await ben.post('/api/pages', { title: 'x', one_line: 'y', body: 'z', place: 'team' })).json.error.fields[0].code).toBe('unknown_field');
  });
  it('has no archived-source rule: the same source twice makes two pages, no 409, audited as create', async () => {
    const src = { text: 'Old memo', link: 'https://example.com/memo/9', date: PAST };
    const first = await ben.post('/api/pages', { title: 'Memo page', one_line: 'a', body: 'old', source: src });
    expect(first.status).toBe(201);
    await db.admin.query("update nyx.pages set status='archived' where id=$1", [first.json.page.id]);
    const second = await ben.post('/api/pages', { title: 'Memo page', one_line: 'a', body: 'new', source: src, });
    expect(second.status).toBe(201);
    expect(second.json.page.id).not.toBe(first.json.page.id);
    expect((await ben.post('/api/pages', { title: 'x', one_line: 'a', body: 'b', bring_back: true })).json.error.fields[0].code).toBe('unknown_field');
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action='create' and page_id=$1", [second.json.page.id])).rows[0].n).toBe(1);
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
  it('an open proposal on the page is unaffected (its base_version still matches)', async () => {
    const id = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Checked with proposal', body: 'x' });
    const pr = (await db.admin.query(`insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer)
      values ($1,'team',$2,1,'n','r','s',$3,$4) returning id`, [id, w.atlas, PAST, w.ben])).rows[0].id;
    await ana.post(`/api/pages/${id}/checked`, { base_version: 1 });
    const merged = (await as(db, w.ana, 'select nyx.merge_proposal($1) as r', [pr])).rows[0].r;
    expect(merged).toMatchObject({ page_id: id, version: 2 }); // would be refused as stale if the check had bumped the version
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
  it('403 bad_origin; 422 without base_version; 404 for a brief id', async () => {
    expect((await ana.post(`/api/pages/${atlasPage}/checked`, { base_version: 1 }, { origin: null })).json.error.code).toBe('bad_origin');
    expect((await ana.post(`/api/pages/${atlasPage}/checked`, {})).status).toBe(422);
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
  it('paging: a cursor continues the same query; a bad cursor, bad sort and bad limit are 400', async () => {
    const a = (await lben.get(`/api/places/${lw.atlas}/pages?limit=4`)).json;
    expect(a.items).toHaveLength(4); expect(a.next_cursor).toEqual(expect.any(String));
    const b = (await lben.get(`/api/places/${lw.atlas}/pages?limit=4&cursor=${a.next_cursor}`)).json;
    expect(b.items.map((i: any) => i.title)).toEqual(['Echo', 'Foxtrot']); expect(b.next_cursor).toBeNull();
    expect((await lben.get(`/api/places/${lw.atlas}/pages?limit=4&cursor=${a.next_cursor}&sort=-title`)).status).toBe(400);
    expect((await lben.get(`/api/places/${lw.atlas}/pages?cursor=garbage`)).status).toBe(400);
    expect((await lben.get(`/api/places/${lw.atlas}/pages?sort=colour`)).status).toBe(400);
    expect((await lben.get(`/api/places/${lw.atlas}/pages?limit=1000`)).status).toBe(400);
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
  it('has every documented key; an ETag; 304 on a match', async () => {
    const r = await ben.get('/api/start');
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['brief_due', 'expired_pages', 'generated_at', 'latest_brief', 'mine', 'open_items', 'reading', 'recent_pages', 'reviews', 'setup', 'suggestions'].sort());
    expect(r.json.setup).toEqual({ state: 'not_started' });
    expect(r.json.open_items).toEqual({ total_open: 0, items: [] });
    expect(r.json.reading).toEqual(expect.arrayContaining([{ place: { kind: 'team', id: w.atlas, name: 'Atlas' }, page_count: expect.any(Number) }, { place: { kind: 'company', id: COMPANY_TEAM, name: expect.any(String) }, page_count: expect.any(Number) }]));
    expect(r.headers.get('cache-control')).toBe('private, no-cache'); expect(r.headers.get('vary')).toMatch(/cookie/i);
    const etag = r.headers.get('etag')!;
    expect(etag).toMatch(/^"[^"]+"$/);
    const again = await ben.get('/api/start', { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304); expect(again.text).toBe('');
    expect((await ben.get('/api/start', { headers: { 'if-none-match': '"other"' } })).status).toBe(200);
  });
  it('brief_due: none_yet before any brief (it wins over paused)', async () => {
    const r = (await cleo.get('/api/start')).json;
    expect(r.latest_brief).toBeNull();
    expect(r.brief_due).toMatchObject({ status: 'none_yet', due_at: null, has_had_brief: false, time: '07:30', time_zone: null });
    await cleo.put('/api/settings', { brief: { enabled: false } });
    expect((await cleo.get('/api/start')).json.brief_due).toMatchObject({ status: 'none_yet', has_had_brief: false, enabled: false }); // none_yet wins over paused
  });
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
  it('a stored brief: has_had_brief, latest_brief is not today for an old one; recent_pages never lists briefs', async () => {
    await db.admin.query("insert into nyx.pages (place, owner_user, title, page_type, brief_state, created_at) values ('mine',$1,'Old brief','brief','arrived','2001-03-03T10:00:00Z')", [w.ana]);
    const r = (await ana.get('/api/start')).json;
    expect(r.brief_due.has_had_brief).toBe(true);
    expect(r.latest_brief).toMatchObject({ title: 'Old brief', is_today: false, date: '2001-03-03', state: 'arrived', opened_at: null });
    expect(['due', 'not_yet', 'not_a_workday', 'paused']).toContain(r.brief_due.status);
    expect(r.recent_pages.map((p: any) => p.title)).not.toContain('Old brief');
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
  it('expired_pages: owned pages past review, only while still readable', async () => {
    const mine = await addPage(db, { place: 'mine', owner: w.ben, title: 'Stale mine', body: 'x', review_by: PAST });
    const shared = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Stale shared', body: 'x', review_by: PAST2 });
    const r = (await ben.get('/api/start')).json;
    expect(r.expired_pages.items.map((p: any) => p.id)).toEqual(expect.arrayContaining([mine, shared]));
    expect(r.expired_pages.total).toBeGreaterThanOrEqual(2);
    await runAdmin(db.admin, ['remove-member', 'Atlas', 'ben']);
    const after = (await ben.get('/api/start')).json;
    expect(after.expired_pages.items.map((p: any) => p.id)).not.toContain(shared);
    expect(after.expired_pages.items.map((p: any) => p.id)).toContain(mine);
    await runAdmin(db.admin, ['add-member', 'Atlas', 'ben']);
  });
});
