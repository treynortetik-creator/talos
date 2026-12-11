import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, seedWorld, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { runTool, nyxPropose, nyxReview } from '../src/tools.ts';
import { buildMcpServer } from '../src/mcp.ts';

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

describe('review_by and source.link on POST /api/proposals', () => {
  it('a change takes both; they are stored, shown, and in the diff', async () => {
    const page = await mkPage();
    const r = await change(page, { source: { ...SRC, link: LINK }, review_by: REVIEW });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.proposal).toMatchObject({ source: { text: SRC.text, link: LINK, date: PAST2 }, review_by: REVIEW });
    const st = await row(r.json.proposal.id);
    expect(st.source_link).toBe(LINK); expect(st.review_by).toBe(REVIEW);
    const d = (await ana.get(`/api/proposals/${r.json.proposal.id}`)).json;
    expect(d.proposed).toMatchObject({ review_by: REVIEW, source: { text: SRC.text, link: LINK, date: PAST2 } });
    expect(d.diff.fields).toContainEqual({ field: 'review_by', before: '2999-12-31', after: REVIEW });
  });
  it('a new page takes both; null means the default', async () => {
    const a = await newPage({ source: { ...SRC, link: LINK }, review_by: REVIEW });
    expect(a.status, JSON.stringify(a.json)).toBe(201);
    expect(a.json.proposal).toMatchObject({ source: { link: LINK }, review_by: REVIEW });
    const b = await newPage({ source: { ...SRC, link: null }, review_by: null });
    expect(b.status).toBe(201);
    expect(b.json.proposal).toMatchObject({ source: { link: null }, review_by: null });
    const st = await row(b.json.proposal.id);
    expect(st.source_link).toBeNull(); expect(st.review_by).toBeNull();
  });
  it('a bad date is 422; so is a link that is not https or is too long', async () => {
    const page = await mkPage();
    for (const bad of ['2999-13-40', 'tomorrow', '2999-1-1', 20990101, true]) {
      for (const make of [() => change(page, { review_by: bad }), () => newPage({ review_by: bad })]) {
        const r = await make();
        expect(r.status, String(bad)).toBe(422);
        expect(r.json.error.fields).toEqual([{ field: 'review_by', code: 'bad_format', message: expect.any(String) }]);
      }
    }
    const longLink = 'https://example.com/' + 'a'.repeat(1990);
    for (const bad of ['http://example.com', 'ftp://example.com/x', 'example.com', 'javascript:alert(1)', longLink, 42, '']) {
      for (const make of [() => change(page, { source: { ...SRC, link: bad } }), () => newPage({ source: { ...SRC, link: bad } })]) {
        const r = await make();
        expect(r.status, String(bad)).toBe(422);
        expect(r.json.error.fields).toEqual([{ field: 'source.link', code: 'bad_format', message: expect.any(String) }]);
      }
    }
    expect((await change(page, { source: { ...SRC, link: 'https://example.com/' + 'a'.repeat(1900) } })).status).toBe(201); // under the limit
  });
});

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
  it('approve_now applies them too', async () => {
    const r = await ana.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: `Now ${++n}`, body: 'b' }, reason: 'r', source: { ...SRC, link: LINK }, review_by: REVIEW, approve_now: true });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const pg = await pageRow(r.json.merged.page_id);
    expect(pg.link).toBe(LINK); expect(pg.rb).toBe(REVIEW);
  });
  it('answer replaces the link with a new source; resubmit keeps both', async () => {
    const page = await mkPage();
    const a = await change(page, { source: { ...SRC, link: LINK }, review_by: REVIEW });
    const id = a.json.proposal.id;
    await ana.post(`/api/proposals/${id}/decide`, { decision: 'ask', note: 'Which meeting?', revision: 1 });
    const ans = await ben.post(`/api/proposals/${id}/answer`, { answer: 'This one', source: { text: 'Finance, again', date: PAST2, link: 'https://example.com/other' } });
    expect(ans.status, JSON.stringify(ans.json)).toBe(200);
    expect(ans.json.source).toEqual({ text: 'Finance, again', link: 'https://example.com/other', date: PAST2 });
    expect(ans.json.review_by).toBe(REVIEW);
    expect((await ben.post(`/api/proposals/${id}/answer`, { answer: 'x', source: { ...SRC, link: 'http://example.com' } })).status).toBe(422);
    await ana.post(`/api/proposals/${id}/decide`, { decision: 'ask', note: 'Again?', revision: 2 });
    const re = await ben.post(`/api/proposals/${id}/resubmit`, {});
    expect(re.status, JSON.stringify(re.json)).toBe(201);
    expect(re.json.proposal).toMatchObject({ source: { text: 'Finance, again', link: 'https://example.com/other' }, review_by: REVIEW });
    const re2 = await ben.post(`/api/proposals/${re.json.proposal.id}/withdraw`, {});
    expect(re2.status).toBe(200);
    const re3 = await ben.post(`/api/proposals/${id}/resubmit`, { source: { text: 'New words', date: PAST2 } });
    expect(re3.status, JSON.stringify(re3.json)).toBe(201);
    expect(re3.json.proposal.source).toEqual({ text: 'New words', link: 'https://example.com/other', date: PAST2 }); // no link given: the earlier one stays
    await ben.post(`/api/proposals/${re3.json.proposal.id}/withdraw`, {});
    const re4 = await ben.post(`/api/proposals/${id}/resubmit`, { source: { text: 'Words', date: PAST2, link: null } });
    expect(re4.json.proposal).toMatchObject({ source: { link: null }, clears_link: true });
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
  it('the same refusals: a bad date, a link that is not https, a link that is too long', async () => {
    const page = await mkPage();
    const base = { place: 'team', page_id: page, changes: { body: 'x' }, reason: 'r', source: 's', source_date: SRC.date };
    for (const patch of [{ review_by: '2999-13-40' }, { review_by: 'soon' }, { source_link: 'http://example.com' }, { source_link: 'example.com' },
      { source_link: 'https://example.com/' + 'a'.repeat(2000) }, { source_link: 'https://exa mple.com' }]) {
      const r = await viaMcp({ ...base, ...patch });
      expect(r.isError, JSON.stringify(patch)).toBe(true);
      expect(r.text, JSON.stringify(patch)).toMatch('review_by' in patch ? /review_by must look like/ : /source_link must be an https address/); // the tool's own words, not the database's
    }
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals where page_id = $1', [page])).rows[0].n).toBe(0);
  });
  it('a merge through nyx_review applies them', async () => {
    const m = await viaMcp({ place: 'team', new: true, team: 'Atlas', changes: { title: `Mcp merge ${++n}`, body: 'b' }, reason: 'r', source: SRC.text, source_date: SRC.date, source_link: LINK, review_by: REVIEW });
    const id = /Proposal ([0-9a-f-]{36})/.exec(m.text)![1];
    const r = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: id, decision: 'merge' }));
    const pageId = /Page ([0-9a-f-]{36})/.exec(r.text)![1];
    const pg = await pageRow(pageId);
    expect(pg.link).toBe(LINK); expect(pg.rb).toBe(REVIEW);
    // MCP: a change with no source_link keeps the page's link; source_link null clears it
    const page = await mkPage();
    await db.admin.query('update nyx.pages set link = $2 where id = $1', [page, LINK]);
    const keep = await viaMcp({ place: 'team', page_id: page, changes: { body: 'k' }, reason: 'r', source: 's', source_date: SRC.date });
    await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: /Proposal ([0-9a-f-]{36})/.exec(keep.text)![1], decision: 'merge' }));
    expect((await pageRow(page)).link).toBe(LINK);
    const clr = await viaMcp({ place: 'team', page_id: page, changes: { body: 'c' }, reason: 'r', source: 's', source_date: SRC.date, source_link: null });
    await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: /Proposal ([0-9a-f-]{36})/.exec(clr.text)![1], decision: 'merge' }));
    expect((await pageRow(page)).link).toBeNull();
    const shown = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: id }));
    expect(shown.text).toContain(LINK); expect(shown.text).toContain(`Review by: ${REVIEW}`);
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
  it('a copy of a copy: the whole family is shut, from the original and from the middle one', async () => {
    const a = await newPage();
    await ask(a.json.proposal.id, 1);
    const b = (await ben.post(`/api/proposals/${a.json.proposal.id}/resubmit`, {})).json.proposal.id;
    await ask(b, 1);
    const c = (await ben.post(`/api/proposals/${b}/resubmit`, {})).json.proposal.id;
    expect((await approve(c)).status).toBe(200);
    for (const id of [a.json.proposal.id, b]) {
      const r = await ben.post(`/api/proposals/${id}/resubmit`, {});
      expect(r.status, id).toBe(409);
    }
  });
  it('not merged: sending again still works (a withdrawn copy, a rejected sibling)', async () => {
    const a = await newPage();
    await ask(a.json.proposal.id, 1);
    const b = (await ben.post(`/api/proposals/${a.json.proposal.id}/resubmit`, {})).json.proposal.id;
    await ben.post(`/api/proposals/${b}/withdraw`, {});
    expect((await ben.post(`/api/proposals/${a.json.proposal.id}/resubmit`, {})).status).toBe(201);
  });
  it('the database refuses it too: a direct insert naming the original is turned away', async () => {
    const a = await newPage();
    await ask(a.json.proposal.id, 1);
    const b = (await ben.post(`/api/proposals/${a.json.proposal.id}/resubmit`, {})).json.proposal.id;
    await approve(b);
    await db.admin.query("update nyx.proposals set state = 'withdrawn' where id = $1", [a.json.proposal.id]);
    await expect(as(db, w.ben, `insert into nyx.proposals (place, team_id, title, body, reason, source, source_date, proposer, replaces_id)
      values ('team',$1,'t','b','r','s',$2,$3,$4)`, [w.atlas, PAST2, w.ben, a.json.proposal.id])).rejects.toThrow(/cannot be sent again/);
  });
});

describe('the insert trigger still pins everything, and checks the link', () => {
  const ins = (who: string, cols: string, vals: unknown[], marks: string) =>
    as(db, who, `insert into nyx.proposals (place, team_id, title, body, reason, source, source_date, proposer, ${cols}) values ('team',$1,'t','b','r','s',$2,$3, ${marks}) returning *`, [w.atlas, PAST2, w.ben, ...vals]);
  it('a link that is not https, has a space, or is too long is refused; a good one and a review_by are kept as given', async () => {
    for (const bad of ['http://example.com', 'example.com', 'https://exa mple.com', 'https://example.com/' + 'a'.repeat(2000), 'https://']) {
      await expect(ins(w.ben, 'source_link', [bad], '$4'), bad.slice(0, 30)).rejects.toThrow(/proposals_source_link_check/);
    }
    const r = (await ins(w.ben, 'source_link, review_by, revision, decided_as, decided_by, review_note, expires_at',
      [LINK, REVIEW, 9, 'owner', w.ana, 'note', '9999-01-01'], '$4,$5,$6,$7,$8,$9,$10')).rows[0];
    expect(r.source_link).toBe(LINK); expect(r.review_by).toBe(REVIEW);
    expect(r.revision).toBe(1); expect(r.decided_as).toBeNull(); expect(r.decided_by).toBeNull(); expect(r.review_note).toBeNull();
    expect(new Date(r.expires_at).getTime() - new Date(r.created_at).getTime()).toBe(7 * 86_400_000);
  });
});

const ask2 = (id: string, rev = 1) => ana.post(`/api/proposals/${id}/decide`, { decision: 'ask', note: 'Why?', revision: rev });
const title = async (id: string) => (await db.admin.query('select title from nyx.proposals where id = $1', [id])).rows[0].title as string;
const pagesTitled = async (t: string) => (await db.admin.query('select count(*)::int as n from nyx.pages where title = $1', [t])).rows[0].n as number;

describe('B1: a new page is never made twice through a family', () => {
  it('A to B to C, then A again: refused while C is live (409, with words); nothing new is written', async () => {
    const a = (await newPage()).json.proposal.id;
    await ask2(a);
    const b = (await ben.post(`/api/proposals/${a}/resubmit`, {})).json.proposal.id;
    await ask2(b);
    const c = (await ben.post(`/api/proposals/${b}/resubmit`, {})).json.proposal.id;
    const d = await ben.post(`/api/proposals/${a}/resubmit`, {});
    expect(d.status, JSON.stringify(d.json)).toBe(409);
    expect(d.json.error.code).toBe('already_decided');
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals where replaces_id = $1', [a])).rows[0].n).toBe(1); // no copy D
    // and a sibling cannot be added to the middle one either
    expect((await ben.post(`/api/proposals/${b}/resubmit`, {})).status).toBe(409);
    expect((await approve(c)).status).toBe(200);
    expect(await pagesTitled(await title(a))).toBe(1);
  });
  it('the expiry route: A expired, B expired, C live, then A again is refused', async () => {
    const a = (await newPage()).json.proposal.id;
    await db.admin.query("update nyx.proposals set expires_at = now() - interval '1 day' where id = $1", [a]);
    const b = (await ben.post(`/api/proposals/${a}/resubmit`, {})).json.proposal.id;
    await db.admin.query("update nyx.proposals set expires_at = now() - interval '1 day' where id = $1", [b]);
    const c = (await ben.post(`/api/proposals/${b}/resubmit`, {})).json.proposal.id;
    expect((await ben.post(`/api/proposals/${a}/resubmit`, {})).status).toBe(409);
    expect((await approve(c)).status).toBe(200);
    expect(await pagesTitled(await title(a))).toBe(1);
  });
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
  it('answer and resubmit: the same 422, and nothing is stored', async () => {
    const a = (await newPage()).json.proposal.id;
    await ask2(a);
    for (const l of BAD) {
      const r = await ben.post(`/api/proposals/${a}/answer`, { answer: 'x', source: { ...SRC, link: l } });
      expect(r.status, JSON.stringify(l)).toBe(422);
      expect(r.json.error.fields[0]).toMatchObject({ field: 'source.link', code: 'bad_format' });
      expect((await ben.post(`/api/proposals/${a}/resubmit`, { source: { ...SRC, link: l } })).status, JSON.stringify(l)).toBe(422);
    }
    expect((await db.admin.query('select source_link from nyx.proposals where id = $1', [a])).rows[0].source_link).toBeNull();
  });
  it('MCP refuses them too', async () => {
    const page = await mkPage();
    for (const l of BAD) {
      const r = await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, { place: 'team', page_id: page, changes: { body: 'x' }, reason: 'r', source: 's', source_date: SRC.date, source_link: l }));
      expect(r.isError, JSON.stringify(l)).toBe(true);
    }
  });
  it('PUT /api/pages refuses them (the same check)', async () => {
    const mine = (await ben.post('/api/pages', { title: `Link page ${++n}`, one_line: 'x', body: 'b', source: { text: 'Chat', date: PAST2 } })).json;
    for (const l of BAD) {
      const r = await ben.put(`/api/pages/${mine.id}`, { base_version: 1, source: { text: 'Chat', link: l, date: PAST2 } });
      expect(r.status, JSON.stringify(l)).toBe(422);
    }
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

describe('S2: MCP takes review_by null, as REST does', () => {
  it('the registered tool schema accepts null for review_by and source_link, and the call works', async () => {
    const srv: any = buildMcpServer(db.app, w.ben, () => ({ nowMs: Date.now(), publicUrl: 'https://example.com', resource: 'https://example.com/mcp' }), null);
    const schema = srv._registeredTools.nyx_propose.inputSchema;
    expect(schema.safeParse({ review_by: null, source_link: null }).success).toBe(true);
    expect(schema.safeParse({ review_by: 5 }).success).toBe(false);
    const pg = await mkPage();
    const r = await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, { place: "team", page_id: pg, changes: { body: "x" }, reason: "r", source: "s", source_date: SRC.date, review_by: null }));
    expect(r.isError).toBeFalsy();
  });
});

describe('S3 and N2: dates Postgres cannot store or that make no sense are refused, not 500', () => {
  it('proposals: review_by and source.date on REST', async () => {
    for (const bad of ['0000-01-01', '1999-12-31', '3000-01-01', '9999-12-31', '2027-02-29']) {
      const r = await newPage({ review_by: bad });
      expect(r.status, bad).toBe(422);
      expect(r.json.error.fields[0]).toMatchObject({ field: 'review_by', code: 'bad_format' });
    }
    for (const bad of ['0000-01-01', '0000-12-31']) {
      const r = await newPage({ source: { ...SRC, date: bad } });
      expect(r.status, bad).toBe(422);
      expect(r.json.error.fields[0]).toMatchObject({ field: 'source.date' });
    }
    expect((await newPage({ review_by: '2000-01-01' })).status).toBe(201);
    expect((await newPage({ review_by: '2999-12-31' })).status).toBe(201);
  });
  it('proposals through MCP: review_by and source_date', async () => {
    const page = await mkPage();
    for (const patch of [{ review_by: '0000-01-01' }, { review_by: '9999-12-31' }, { review_by: '1999-12-31' }, { source_date: '0000-01-01' }, { source_date: '2027-02-29' }]) {
      const r = await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, { place: 'team', page_id: page, changes: { body: 'x' }, reason: 'r', source: 's', source_date: SRC.date, ...patch }));
      expect(r.isError, JSON.stringify(patch)).toBe(true);
    }
  });
  it('pages: PUT review_by and source.date', async () => {
    const mine = (await ben.post('/api/pages', { title: `Date page ${++n}`, one_line: 'x', body: 'b', source: { text: 'Chat', date: PAST2 } })).json;
    for (const patch of [{ review_by: '0000-01-01' }, { source: { text: 'Chat', date: '0000-01-01' } }]) {
      const r = await ben.put(`/api/pages/${mine.id}`, { base_version: 1, ...patch });
      expect(r.status, JSON.stringify(patch)).toBe(422);
    }
  });
  it('the trigger bounds review_by for a signed-in insert', async () => {
    for (const bad of ['infinity', '9999-12-31', '1999-12-31', '0001-01-01']) {
      await expect(as(db, w.ben, `insert into nyx.proposals (place, team_id, title, body, reason, source, source_date, proposer, review_by) values ('team',$1,'t','b','r','s',$2,$3,$4)`, [w.atlas, PAST2, w.ben, bad]), bad).rejects.toThrow(/between the years 2000 and 2999/);
    }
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
  it('a web approve against a resubmit of the same (expired but unswept) proposal: no 40P01, and never two live members', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await chain();
      await db.admin.query("update nyx.proposals set expires_at = now() - interval '1 day' where id = $1", [c]);
      const [web, re] = await Promise.all([approve(c), ben.post(`/api/proposals/${c}/resubmit`, {})]);
      expect(web.status, JSON.stringify(web.json)).toBeLessThan(500);
      expect(re.status, JSON.stringify(re.json)).toBeLessThan(500);
      expect(web.status).toBe(409); // it ran out of time
    }
  });
  it('a web ask or reject against an MCP merge, and the sweep against both, never deadlock', async () => {
    for (let i = 0; i < 4; i++) {
      const c = await chain();
      const [web, mcp, swept] = await Promise.all([
        ana.post(`/api/proposals/${c}/decide`, { decision: 'reject', note: 'No.', revision: 1 }), mcpMerge(c),
        db.admin.query('select nyx.expire_proposals()')]);
      expect(web.status, JSON.stringify(web.json)).toBeLessThan(500);
      expect(mcp.text).toMatch(/^Merged|already|no longer/);
      expect(swept.rowCount).toBe(1);
    }
  });
  it('the table check refuses text-direction marks in a link', async () => {
    const a = (await newPage()).json.proposal.id;
    for (const l of ['https://example.com/\u202eabc', 'https://example.com/\u2066x', 'https://exa\u202emple.com/']) {
      await expect(db.admin.query('update nyx.proposals set source_link = $2 where id = $1', [a, l]), JSON.stringify(l)).rejects.toThrow(/proposals_source_link_check/);
    }
  });
});
