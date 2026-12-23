import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, seedWorld, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { runTool, nyxPropose, nyxReview } from '../src/tools.ts';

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
const row = async (id: string) => (await db.admin.query('select * from nyx.proposals where id = $1', [id])).rows[0];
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
  it('a new page: the given date and link, or approve day + 180', async () => {
    const a = await newPage({ source: { ...SRC, link: LINK }, review_by: REVIEW });
    const ra = await approve(a.json.proposal.id);
    expect(ra.status).toBe(200);
    const pa = await pageRow(ra.json.merged.page_id);
    expect(pa.link).toBe(LINK); expect(pa.rb).toBe(REVIEW);
    const b = await newPage();
    const rb = await approve(b.json.proposal.id);
    const pb = (await db.admin.query('select link, (review_by - checked_date) as d from nyx.pages where id = $1', [rb.json.merged.page_id])).rows[0];
    expect(pb.link).toBeNull(); expect(pb.d).toBe(180);
  });
});

describe('MCP nyx_propose agrees with REST', () => {
  const cols = 'page_id, place, team_id, base_version, title, body, reason, source, source_link, source_date, review_by, proposer, reviewer_id, state';
  const viaMcp = async (a: Record<string, unknown>) => runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, a));
  it('the same two fields are stored the same way, for a change and a new page', async () => {
    const page = await mkPage();
    const rest = await change(page, { source: { ...SRC, link: LINK }, review_by: REVIEW });
    const m = await viaMcp({ place: 'team', page_id: page, changes: { body: 'Line 2.\n' }, reason: 'because', source: SRC.text, source_date: SRC.date, source_link: LINK, review_by: REVIEW });
    const mid = /Proposal ([0-9a-f-]{36}) is open/.exec(m.text)![1];
    expect((await row(mid)).source_link).toBe(LINK);
    const q = (id: string) => db.admin.query(`select ${cols} from nyx.proposals where id = $1`, [id]).then((r) => r.rows[0]);
    expect(await q(mid)).toEqual(await q(rest.json.proposal.id));
    const restN = await newPage({ source: { ...SRC, link: LINK }, review_by: REVIEW });
    const mn = await viaMcp({ place: 'team', new: true, team: 'Atlas', changes: { title: `Same ${n}`, body: 'b' }, reason: 'r', source: SRC.text, source_date: SRC.date, source_link: LINK, review_by: REVIEW });
    const nid = /Proposal ([0-9a-f-]{36})/.exec(mn.text)![1];
    const a = await q(nid); const b = await q(restN.json.proposal.id);
    expect({ ...a, title: null }).toEqual({ ...b, title: null });
    expect(a.review_by).toBe(REVIEW);
    // an explicit null clears the link, on both sides alike; left out keeps it
    const pgx = await mkPage();
    const rn = await change(pgx, { source: { ...SRC, link: null } });
    const mnl = await viaMcp({ place: 'team', page_id: await mkPage(), changes: { body: 'Line 2.\n' }, reason: 'because', source: SRC.text, source_date: SRC.date, source_link: null });
    expect((await row(rn.json.proposal.id)).clear_link).toBe(true);
    expect((await row(/Proposal ([0-9a-f-]{36})/.exec(mnl.text)![1])).clear_link).toBe(true);
    expect((await row(rest.json.proposal.id)).clear_link).toBe(false);
    // left out means the defaults, the same on both sides
    const m0 = await viaMcp({ place: 'team', page_id: await mkPage(), changes: { body: 'x' }, reason: 'r', source: 's', source_date: SRC.date });
    const r0 = await row(/Proposal ([0-9a-f-]{36})/.exec(m0.text)![1]);
    expect(r0.source_link).toBeNull(); expect(r0.review_by).toBeNull();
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

describe('S1: a link is one https address on one line, everywhere', () => {
  const BAD = ['HTTPS://example.com/x', ' https://example.com/x', 'https:example.com', 'https:\\\\example.com\\x', 'https://exa\tmple.com', 'https://exa\nmple.com',
    'https://example.com/\u0000', 'https://user:pw@example.com/', 'https://example.org@example.com/', 'https://example.com/\u202eabc', 'https:///x', 'https://'];
  it('create: every one is 422 on source.link', async () => {
    for (const l of BAD) {
      const r = await newPage({ source: { ...SRC, link: l } });
      expect(r.status, JSON.stringify(l)).toBe(422);
      expect(r.json.error.fields).toEqual([{ field: 'source.link', code: 'bad_format', message: expect.any(String) }]);
    }
    expect((await newPage({ source: { ...SRC, link: 'https://example.com/a?b=c#d' } })).status).toBe(201);
    expect((await newPage({ source: { ...SRC, link: 'https://example.com:8443' } })).status).toBe(201);
  });
  it('the table says no as well: an insert or an update (the answer path) with a bad link, and a link with clear_link', async () => {
    const a = (await newPage()).json.proposal.id;
    for (const l of ['HTTPS://example.com/x', 'https:\\\\example.com\\x', 'https://exa\nmple.com', 'https://user@example.com/']) {
      await expect(db.admin.query('update nyx.proposals set source_link = $2 where id = $1', [a, l]), l).rejects.toThrow(/proposals_source_link_check/);
    }
    await expect(db.admin.query("update nyx.proposals set source_link = 'https://example.com/', clear_link = true where id = $1", [a])).rejects.toThrow(/proposals_clear_link_check/);
    await expect(db.admin.query('update nyx.proposals set source_link = $2 where id = $1', [a, 'https://example.com/' + 'a'.repeat(2000)])).rejects.toThrow(/proposals_source_link_check/);
  });
});

describe('N3: the family helpers are not callable by the app', () => {
  it('a signed-in person cannot ask whether a proposal she cannot see was approved', async () => {
    const a = (await newPage()).json.proposal.id;
    await expect(as(db, w.cleo, 'select nyx.family_merged($1)', [a])).rejects.toThrow(/permission denied/);
    await expect(as(db, w.cleo, 'select nyx.family_live($1, null)', [a])).rejects.toThrow(/permission denied/);
  });
});

describe('F1: one lock order (family first proposal, then the proposal), so nothing deadlocks', () => {
  /** A to B to C in one family: C is the live one, with a root (A) that is a different row. */
  const chain = async () => {
    const a = (await newPage()).json.proposal.id;
    await ask2(a);
    const b = (await ben.post(`/api/proposals/${a}/resubmit`, {})).json.proposal.id;
    await ask2(b);
    return (await ben.post(`/api/proposals/${b}/resubmit`, {})).json.proposal.id as string;
  };
  const mcpMerge = (id: string) => runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: id, decision: 'merge' }));
  it('a web approve against an MCP merge of the same proposal: one wins, the other is refused, never 40P01', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await chain();
      const [web, mcp] = await Promise.all([approve(c), new Promise((r) => setTimeout(r, 120 * (i % 3))).then(() => mcpMerge(c))]); // staggered, so each ordering of the two is met
      expect(web.status, JSON.stringify(web.json)).toBeLessThan(500);
      expect(mcp.text).toMatch(/^Merged|already/); // a refusal in words, not "Nyx could not do that" (what a deadlock looks like)
      expect([web.status === 200, !mcp.isError && /^Merged/.test(mcp.text)].filter(Boolean)).toHaveLength(1);
      expect((await db.admin.query("select count(*)::int as n from nyx.proposals where id = $1 and state = 'merged'", [c])).rows[0].n).toBe(1);
    }
  });
});
