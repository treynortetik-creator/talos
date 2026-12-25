import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, seedWorld, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client; let n = 0; let gusId: string;
const LINK = 'https://example.com/finance/2999';
const REVIEW = '2998-06-15';
const SRC = { text: 'Finance meeting', date: PAST2 };

beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  gusId = (await db.admin.query("insert into nyx.users (handle, display_name) values ('gus','Gus') returning id")).rows[0].id;
  await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, gusId]);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
});
afterAll(async () => { await api.close(); await db.drop(); });

const mkPage = () => addPage(db, { place: 'team', owner: gusId, team: w.atlas, title: `Fields page ${++n}`, one_line: 'old', body: 'Line one.\n', aliases: [] });
const pageRow = async (id: string) => (await db.admin.query('select *, review_by::text as rb from nyx.pages where id = $1', [id])).rows[0];
const change = (page: string, extra: Record<string, unknown> = {}) =>
  ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'Line 2.\n' }, reason: 'because', source: SRC, ...extra });
const newPage = (extra: Record<string, unknown> = {}) =>
  ben.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: `New ${++n}`, body: 'b' }, reason: 'r', source: SRC, ...extra });
const approve = (id: string, rev = 1) => ana.post(`/api/proposals/${id}/decide`, { decision: 'approve', revision: rev });

describe('approve applies them', () => {
  it('a change: a given link replaces the page\'s, a missing link keeps it, only null clears it; review_by is the given date or approve day + 180', async () => {
    const page = await mkPage();
    await db.admin.query("update nyx.pages set link = 'https://example.com/old' where id = $1", [page]);
    const a = await change(page, { base_version: 2, source: { ...SRC, link: LINK }, review_by: REVIEW }); // the update above made version 2
    expect(a.status, JSON.stringify(a.json)).toBe(201);
    expect((await approve(a.json.proposal.id)).status).toBe(200);
    let pg = await pageRow(page);
    expect(pg.link).toBe(LINK); expect(pg.rb).toBe(REVIEW); expect(pg.version).toBe(3);
    // source without a link: the page keeps its link; no review_by: approve day + 180 (approval is a check)
    const b = await ben.post('/api/proposals', { page_id: page, base_version: 3, changes: { body: 'Line 3.\n' }, reason: 'r', source: SRC });
    expect(b.json.proposal.clears_link).toBe(false);
    expect((await approve(b.json.proposal.id)).status).toBe(200);
    pg = (await db.admin.query('select link, version, (review_by - checked_date) as d from nyx.pages where id = $1', [page])).rows[0];
    expect(pg.link).toBe(LINK); expect(pg.version).toBe(4); expect(pg.d).toBe(180);
    // only an explicit null clears it
    const c = await ben.post('/api/proposals', { page_id: page, base_version: 4, changes: { body: 'Line 4.\n' }, reason: 'r', source: { ...SRC, link: null } });
    expect(c.json.proposal).toMatchObject({ clears_link: true, source: { link: null } });
    expect((await approve(c.json.proposal.id)).status).toBe(200);
    expect((await pageRow(page)).link).toBeNull();
  });
});

describe('a proposal cannot be sent again once any copy of it was approved', () => {
  const ask = (id: string, rev: number) => ana.post(`/api/proposals/${id}/decide`, { decision: 'ask', note: 'Why?', revision: rev });
  it('a new page: the copy is approved, then the original is refused (409, with words); no second copy', async () => {
    const a = await newPage();
    await ask(a.json.proposal.id, 1);
    const b = await ben.post(`/api/proposals/${a.json.proposal.id}/resubmit`, {});
    expect(b.status).toBe(201);
    expect((await approve(b.json.proposal.id)).status).toBe(200);
    const again = await ben.post(`/api/proposals/${a.json.proposal.id}/resubmit`, {});
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe('already_decided');
    expect(again.json.error.message).toMatch(/copy of this proposal was already approved/);
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals where replaces_id = $1', [a.json.proposal.id])).rows[0].n).toBe(1);
  });
});

const ask2 = (id: string, rev = 1) => ana.post(`/api/proposals/${id}/decide`, { decision: 'ask', note: 'Why?', revision: rev });
const title = async (id: string) => (await db.admin.query('select title from nyx.proposals where id = $1', [id])).rows[0].title as string;
const pagesTitled = async (t: string) => (await db.admin.query('select count(*)::int as n from nyx.pages where title = $1', [t])).rows[0].n as number;

describe('B1: a new page is never made twice through a family', () => {
  it('approve is the second defence: two live members written past the resubmit rule cannot both be approved (409, same words)', async () => {
    const a = (await newPage()).json.proposal.id;
    await ask2(a);
    const b = (await ben.post(`/api/proposals/${a}/resubmit`, {})).json.proposal.id;
    // a second live member of the family (a child of the live b), made the way only the owner role can (no trigger for it)
    const d = (await db.admin.query(`insert into nyx.proposals (place, team_id, title, body, reason, source, source_date, proposer, reviewer_id, replaces_id)
      select place, team_id, title, body, reason, source, source_date, proposer, reviewer_id, id from nyx.proposals where id = $1 returning id`, [b])).rows[0].id; // a live child of the live b
    expect((await approve(b)).status).toBe(200);
    const r = await approve(d);
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.error.code).toBe('already_decided');
    expect(r.json.error.message).toBe('A copy of this proposal was already approved.');
    expect(await pagesTitled(await title(a))).toBe(1);
  });
  it('two approvals at once: exactly one page', async () => {
    const a = (await newPage()).json.proposal.id;
    await ask2(a);
    const b = (await ben.post(`/api/proposals/${a}/resubmit`, {})).json.proposal.id;
    const d = (await db.admin.query(`insert into nyx.proposals (place, team_id, title, body, reason, source, source_date, proposer, reviewer_id, replaces_id)
      select place, team_id, title, body, reason, source, source_date, proposer, reviewer_id, id from nyx.proposals where id = $1 returning id`, [b])).rows[0].id; // a live child of the live b
    const rs = await Promise.all([approve(b), approve(d)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await pagesTitled(await title(a))).toBe(1);
  });
});

describe('N3: the family helpers are not callable by the app', () => {
  it('a signed-in person cannot ask whether a proposal she cannot see was approved', async () => {
    const a = (await newPage()).json.proposal.id;
    await expect(as(db, w.cleo, 'select nyx.family_merged($1)', [a])).rejects.toThrow(/permission denied/);
    await expect(as(db, w.cleo, 'select nyx.family_live($1, null)', [a])).rejects.toThrow(/permission denied/);
  });
});
