import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, uuid, type Api } from './api-helpers.ts';
import { FakeClock } from '../src/clock.ts';
import { runTool, nyxReview } from '../src/tools.ts';

const T0 = Date.parse('2999-01-01T00:00:00Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + 'Z';
let db: TestDb; let w: World; let api: Api; let real: Api; const clock = new FakeClock(T0);
let ana: Client; let ben: Client; let cleo: Client; let gus: Client; let out: Client;
let gusId: string; let eveId: string; let n = 0;

beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db, { clock }); real = await startApi(db);
  gusId = (await db.admin.query("insert into nyx.users (handle, display_name) values ('gus','Gus') returning id")).rows[0].id;
  eveId = (await db.admin.query("insert into nyx.users (handle, display_name) values ('eve','Eve') returning id")).rows[0].id;
  await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false),($1,$3,false)', [w.atlas, gusId, eveId]);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
  gus = await new Client(api).signIn('gus'); out = new Client(api);
});
afterAll(async () => { await api.close(); await real.close(); await db.drop(); });
beforeEach(() => clock.set(T0));

const SRC = { text: 'Finance meeting', date: PAST2 };
/** What the API shows for SRC: the same, with the link it did not have. */
const SRC_OUT = { text: 'Finance meeting', link: null, date: PAST2 };
/** A fresh Atlas page owned by gus (a plain member, so ana is a curator who is not the owner). */
const mkPage = async (o: { owner?: string; title?: string; body?: string } = {}) =>
  addPage(db, { place: 'team', owner: o.owner ?? gusId, team: w.atlas, title: o.title ?? `Page ${++n}`, one_line: 'old one line', body: o.body ?? 'Line one.\nLine two.\n', aliases: ['alias'] });
const version = async (id: string) => (await db.admin.query('select version from nyx.pages where id = $1', [id])).rows[0].version as number;
const mk = async (c: Client, pageId: string, extra: Record<string, unknown> = {}) => {
  const base = await version(pageId);
  const r = await c.post('/api/proposals', { page_id: pageId, base_version: base, changes: { body: 'Line one.\nLine 2 changed.\n' }, reason: 'because', source: SRC, ...extra });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.proposal as any;
};
const decide = (c: Client, id: string, body: unknown, o = {}) => c.post(`/api/proposals/${id}/decide`, body, o);
const row = async (id: string) => (await db.admin.query('select * from nyx.proposals where id = $1', [id])).rows[0];
const patchPage = (id: string, sql: string) => db.admin.query(`update nyx.pages set ${sql} where id = $1`, [id]);

describe('POST /api/proposals: create', () => {
  it('a change: 201, the full proposal; the page owner is asked; expires 7 days on', async () => {
    const page = await mkPage({ title: 'Refund limits' });
    const r = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'New text.\n' }, reason: 'Finance changed it.', source: SRC });
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(r.json.merged).toBeNull();
    const p = r.json.proposal;
    expect(p).toEqual({
      id: expect.any(String), kind: 'change', state: 'open', revision: 1, place: { kind: 'team', id: w.atlas, name: 'Atlas' },
      page: { id: page, title: 'Refund limits' }, title: 'Refund limits', summary: 'Finance changed it.', reason: 'Finance changed it.', source: SRC_OUT, clears_link: false, review_by: null,
      proposer: { id: w.ben, display_name: 'Ben', is_me: true }, reviewer: { id: gusId, display_name: 'Gus', is_me: false },
      created_at: iso(T0), expires_at: iso(T0 + 7 * DAY), waiting_days: 0, decided_at: null, decided_by: null, note: null,
      self_approved: false, owner_told: false, replaces: null, base_version: 1, current_version: 1, page_moved: false,
      decide_as: [], decided_as: null,
      can: { withdraw: true, decide: false, answer: false, resubmit: false, hand_on: false },
      events: [{ at: iso(T0), kind: 'created', by: { id: w.ben, display_name: 'Ben', is_me: true }, note: null }],
    });
    expect(uuid(p.id)).toBe(true);
    const stored = await row(p.id);
    expect(stored.body).toBe('New text.\n'); expect(stored.title).toBeNull();
    expect((await db.admin.query("select detail, page_id, proposal_id from nyx.audit_log where action = 'propose' and proposal_id = $1", [p.id])).rowCount).toBe(1);
  });
  it('404 for a page or team the caller cannot see (never told apart); 422 for the caller\'s own Mine page', async () => {
    const page = await mkPage();
    const benMine = await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben private' });
    const cleoMine = await addPage(db, { place: 'mine', owner: w.cleo, title: 'Cleo private' });
    const body = (o: object) => ({ base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC, ...o });
    const answers = [];
    for (const id of [page, cleoMine, '00000000-0000-4000-8000-000000000000']) {
      const r = await cleo.post('/api/proposals', body({ page_id: id }));
      if (id === cleoMine) { expect(r.status).toBe(422); continue; }
      expect(r.status, id).toBe(404); answers.push(JSON.stringify(r.json));
    }
    expect((await ben.post('/api/proposals', body({ page_id: cleoMine }))).status).toBe(404);
    expect(new Set(answers).size).toBe(1);
    const own = await ben.post('/api/proposals', body({ page_id: benMine }));
    expect(own.status).toBe(422); expect(own.json.error.fields[0]).toMatchObject({ field: 'page_id', code: 'not_allowed' });
    const teams = [];
    for (const id of [w.atlas, '00000000-0000-4000-8000-000000000001']) {
      const r = await cleo.post('/api/proposals', { new_page: { place: 'team', team_id: id }, changes: { title: 't', body: 'b' }, reason: 'r', source: SRC });
      expect(r.status).toBe(404); teams.push(JSON.stringify(r.json));
    }
    expect(teams[0]).toBe(teams[1]);
    const mineNew = await ben.post('/api/proposals', { new_page: { place: 'mine' }, changes: { title: 't', body: 'b' }, reason: 'r', source: SRC });
    expect(mineNew.status).toBe(422);
  });
  it('409 version_conflict with the page as it is now; nothing is created', async () => {
    const page = await mkPage();
    await patchPage(page, "body = 'moved on'");
    const before = (await db.admin.query('select count(*)::int as n from nyx.proposals')).rows[0].n;
    const r = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 2, current: { id: page, body: 'moved on' } });
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals')).rows[0].n).toBe(before);
  });
  it('approve_now: refused (403) for a plain member; for a curator it publishes at once, flagged as her own approval', async () => {
    const page = await mkPage({ owner: w.ana });
    const no = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC, approve_now: true });
    expect(no.status).toBe(403); expect(no.json.error.code).toBe('forbidden');
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals where page_id = $1', [page])).rows[0].n).toBe(0);
    const r = await ana.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'Live now.\n' }, reason: 'r', source: SRC, approve_now: true });
    expect(r.status).toBe(201);
    expect(r.json.merged).toEqual({ page_id: page, version: 2, self_approved: true });
    expect(r.json.proposal).toMatchObject({ state: 'merged', self_approved: true, decided_by: { id: w.ana }, decided_as: 'owner', owner_told: false });
    const pg = (await db.admin.query('select body, version from nyx.pages where id = $1', [page])).rows[0];
    expect(pg).toEqual({ body: 'Live now.\n', version: 2 });
    const np = await ana.post('/api/proposals', { new_page: { place: 'company' }, changes: { title: 'Shiny', body: 'b' }, reason: 'r', source: SRC, approve_now: true });
    expect(np.json.merged).toMatchObject({ version: 1, self_approved: true });
    expect((await db.admin.query('select owner_user from nyx.pages where id = $1', [np.json.merged.page_id])).rows[0].owner_user).toBe(w.ana);
  });
});

describe('POST /api/proposals/:id/decide', () => {
  it('a non-reviewer outsider cannot decide (404, nothing changes); the proposer who is not a decider is told 403', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    for (const d of ['approve', 'reject']) {
      const r = await decide(cleo, p.id, { decision: d, note: 'n', revision: 1 });
      expect(r.status).toBe(404); expect(r.json.error.code).toBe('not_found');
    }
    const eve = await new Client(api).signIn('eve'); // a member who owns nothing: cannot see it either
    expect((await decide(eve, p.id, { decision: 'approve', revision: 1 })).status).toBe(404);
    for (const d of ['approve', 'reject', 'ask']) {
      const r = await decide(ben, p.id, { decision: d, note: 'n', revision: 1 });
      expect(r.status, d).toBe(403); expect(r.json.error.code).toBe('forbidden');
    }
    expect((await row(p.id)).state).toBe('open');
    expect((await db.admin.query('select body from nyx.pages where id = $1', [page])).rows[0].body).toBe('Line one.\nLine two.\n');
  });
  it('409 proposal_changed when the revision moved (the proposer answered); 409 version_conflict when the page moved', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q?', revision: 1 });
    expect((await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'a' })).status).toBe(200);
    const stale = await decide(ana, p.id, { decision: 'approve', revision: 1 });
    expect(stale.status).toBe(409); expect(stale.json.error.code).toBe('proposal_changed'); expect(stale.json.error.proposal).toMatchObject({ revision: 2, state: 'open' });
    await patchPage(page, "body = 'someone else'");
    const moved = await decide(ana, p.id, { decision: 'approve', revision: 2 });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toMatchObject({ code: 'version_conflict', current_version: 2, current: { id: page, body: 'someone else' } });
    expect((await row(p.id)).state).toBe('open'); // nothing was written
    expect((await decide(ana, p.id, { decision: 'reject', note: 'moved', revision: 2 })).status).toBe(200); // a moved proposal can still be rejected
    const got = await ana.get(`/api/proposals/${p.id}`);
    expect(got.json.proposal.page_moved).toBe(true);
  });
  it('an expired proposal cannot be decided (the clock is the fake one: 7 days on)', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    clock.set(T0 + 7 * DAY - 1000);
    const live = await ana.get(`/api/proposals/${p.id}`);
    expect(live.json.proposal.state).toBe('open');
    clock.set(T0 + 7 * DAY + 1000);
    for (const body of [{ decision: 'approve', revision: 1 }, { decision: 'reject', note: 'x', revision: 1 }, { decision: 'ask', note: 'x', revision: 1 }]) {
      const r = await decide(ana, p.id, body);
      expect(r.status, JSON.stringify(body)).toBe(409);
      expect(r.json.error.code).toBe('already_decided'); expect(r.json.error.proposal.state).toBe('expired');
    }
    expect((await db.admin.query('select body from nyx.pages where id = $1', [page])).rows[0].body).toBe('Line one.\nLine two.\n');
    const got = (await ana.get(`/api/proposals/${p.id}`)).json.proposal;
    expect(got).toMatchObject({ state: 'expired', can: { decide: false, withdraw: false, answer: false, hand_on: false } });
    expect(got.events.at(-1)).toMatchObject({ kind: 'expired', at: iso(T0 + 7 * DAY) });
  });
});

describe('POST /api/proposals/:id/answer', () => {
  it('the proposer answers: back to open, revision up, 7 days again, the reviewer stays, given fields replace', async () => {
    const page = await mkPage();
    const p = await mk(ben, page, { reviewer_id: w.ana });
    await decide(ana, p.id, { decision: 'ask', note: 'Before or after tax?', revision: 1 });
    clock.set(T0 + 3 * DAY);
    const r = await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'Before tax.', changes: { body: 'Fixed text.\n' }, reason: 'new reason', source: { text: 'Memo', date: PAST } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({
      id: p.id, state: 'open', revision: 2, reason: 'new reason', source: { text: 'Memo', date: PAST }, reviewer: { id: w.ana },
      expires_at: iso(T0 + 10 * DAY), note: 'Before or after tax?', can: { withdraw: true, answer: false },
    });
    const st = await row(p.id);
    expect(st.body).toBe('Fixed text.\n'); expect(st.title).toBeNull();
    expect(r.json.events.map((e: any) => [e.kind, e.note])).toEqual([['created', null], ['asked', 'Before or after tax?'], ['answered', 'Before tax.']]);
    expect(r.json.waiting_days).toBe(0);
    clock.set(T0 + 5 * DAY + 1000);
    expect((await ana.get(`/api/proposals/${p.id}`)).json.proposal.waiting_days).toBe(2); // counted from the answer
    expect((await decide(ana, p.id, { decision: 'approve', revision: 2 })).status).toBe(200);
  });
});

describe('POST /api/proposals/:id/resubmit', () => {
  it('from changes_requested: a new open proposal against the page now; the old one is withdrawn', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    clock.set(T0 + 2 * DAY);
    const r = await ben.post(`/api/proposals/${p.id}/resubmit`, { reason: 'Better reason', changes: { one_line: 'new line' } });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const np = r.json.proposal;
    expect(np).toMatchObject({ state: 'open', replaces: p.id, reason: 'Better reason', revision: 1, expires_at: iso(T0 + 9 * DAY), base_version: 1, reviewer: { id: gusId } });
    expect(np.id).not.toBe(p.id);
    expect(np.events.map((e: any) => e.kind)).toEqual(['created', 'resubmitted']);
    const st = await row(np.id);
    expect(st).toMatchObject({ one_line: 'new line', body: 'Line one.\nLine 2 changed.\n' });
    expect((await row(p.id)).state).toBe('withdrawn');
  });
});

describe('a proposer who lost access to the place (migration 009)', () => {
  it('read, answer, withdraw, decide, send again and hand on are all 404; creating on the page is 404; the lists leave it out', async () => {
    const fayId = (await db.admin.query("insert into nyx.users (handle, display_name) values ('fay','Fay') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, fayId]);
    const fay = await new Client(api).signIn('fay');
    const page = await mkPage();
    const asked = await mk(fay, page);
    await decide(ana, asked.id, { decision: 'ask', note: 'q?', revision: 1 });
    const open = await mk(fay, page);
    const seen = (await fay.get('/api/proposals?view=mine')).json.items.map((x: any) => x.id);
    expect(seen).toContain(asked.id);
    await db.admin.query('delete from nyx.team_members where user_id = $1', [fayId]); // removed from Atlas
    const calls: [string, () => Promise<any>][] = [
      ['read', () => fay.get(`/api/proposals/${asked.id}`)],
      ['answer', () => fay.post(`/api/proposals/${asked.id}/answer`, { answer: 'a' })],
      ['withdraw', () => fay.post(`/api/proposals/${open.id}/withdraw`, {})],
      ['resubmit', () => fay.post(`/api/proposals/${asked.id}/resubmit`, {})],
      ['decide', () => decide(fay, open.id, { decision: 'approve', revision: 1 })],
      ['reviewer', () => fay.req('PUT', `/api/proposals/${open.id}/reviewer`, { reviewer_id: w.ana })],
      ['create on the page', () => fay.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC })],
      ['create a new page in the team', () => fay.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: 't', body: 'b' }, reason: 'r', source: SRC })],
    ];
    const answers = new Set<string>();
    for (const [what, call] of calls) { const r = await call(); expect(r.status, what).toBe(404); answers.add(JSON.stringify(r.json)); }
    expect(answers.size).toBe(1);
    expect((await fay.get('/api/proposals?view=all')).json.items).toEqual([]);
    expect((await fay.get('/api/proposals?view=mine')).json.items).toEqual([]);
    expect((await row(asked.id)).state).toBe('changes_requested'); expect((await row(open.id)).state).toBe('open'); // nothing was written
    expect((await ana.get(`/api/proposals/${asked.id}`)).status).toBe(200); // the deciders still see it
  });
});

describe('REST and MCP use one set of rules', () => {
  it('a decision made by the MCP tool obeys the REST rules: a question blocks a merge, an expired one cannot be merged, reject works on a question', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    const merge = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: p.id, decision: 'merge' }));
    expect(merge.isError).toBe(true); expect((await row(p.id)).state).toBe('changes_requested');
    const rej = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: p.id, decision: 'reject', note: 'nope' }));
    expect(rej.isError).toBeUndefined();
    const st = await ana.get(`/api/proposals/${p.id}`);
    expect(st.json.proposal).toMatchObject({ state: 'rejected', decided_as: 'curator' });
    expect(st.json.proposal.events.at(-1).kind).toBe('rejected');
    const q = await mk(ben, page);
    await db.admin.query("update nyx.proposals set expires_at = '2001-01-01' where id = $1", [q.id]); // long gone by the database's own clock
    const old = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: q.id, decision: 'merge' }));
    expect(old.isError).toBe(true);
    expect((await row(q.id)).state).toBe('open');
  });
});

describe('the expiry sweep', () => {
  it('writes expired and its event once; reads agree before and after', async () => {
    await db.admin.query('delete from nyx.proposal_events'); await db.admin.query('delete from nyx.proposals');
    const page = await mkPage();
    const p = await mk(ben, page);
    const q = await mk(ben, page);
    await decide(ana, q.id, { decision: 'ask', note: 'q', revision: 1 });
    const keep = await mk(ben, page);
    await db.admin.query("update nyx.proposals set expires_at = '2001-01-01' where id = any ($1)", [[p.id, q.id]]);
    const n1 = (await db.app.query('select nyx.expire_proposals() as n')).rows[0].n;
    expect(n1).toBe(2);
    expect((await row(p.id)).state).toBe('expired'); expect((await row(q.id)).state).toBe('expired'); expect((await row(keep.id)).state).toBe('open');
    expect((await db.app.query('select nyx.expire_proposals() as n')).rows[0].n).toBe(0);
    const got = (await ana.get(`/api/proposals/${p.id}`)).json.proposal;
    expect(got.state).toBe('expired'); expect(got.events.filter((e: any) => e.kind === 'expired')).toHaveLength(1);
    expect((await db.admin.query("select count(*)::int as n from nyx.proposal_events where kind = 'expired'")).rows[0].n).toBe(2);
  });
});

describe('S3: a proposal can be sent again once', () => {
  it('in series: a second resubmit while the copy is live is 409; once the copy is decided the original may be sent again', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await ben.post(`/api/proposals/${p.id}/withdraw`, {});
    const first = await ben.post(`/api/proposals/${p.id}/resubmit`, {});
    expect(first.status).toBe(201);
    const second = await ben.post(`/api/proposals/${p.id}/resubmit`, {});
    expect(second.status).toBe(409); expect(second.json.error.code).toBe('already_decided');
    expect((await db.admin.query("select count(*)::int as n from nyx.proposals where replaces_id = $1 and state = 'open'", [p.id])).rows[0].n).toBe(1);
    await decide(ana, first.json.proposal.id, { decision: 'reject', note: 'No.', revision: 1 });
    expect((await ben.post(`/api/proposals/${p.id}/resubmit`, {})).status).toBe(201);
  });
});

describe('S5: a proposer who left cannot have their proposal approved', () => {
  it('a new page: 409 proposer_left, nothing is created, the proposal stays open and can be rejected', async () => {
    const lee = (await db.admin.query("insert into nyx.users (handle, display_name) values ('lee','Lee') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, lee]);
    const leeC = await new Client(api).signIn('lee');
    const r0 = await leeC.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: 'Orphan page', body: 'b' }, reason: 'r', source: SRC });
    const id = r0.json.proposal.id;
    await db.admin.query('delete from nyx.team_members where user_id = $1', [lee]);
    const r = await decide(ana, id, { decision: 'approve', revision: 1 });
    expect(r.status).toBe(409); expect(r.json.error.code).toBe('proposer_left');
    expect(r.json.error.message).toBe('The person who suggested this can no longer see this place.');
    expect(r.json.error.proposal).toMatchObject({ id, state: 'open' });
    expect((await db.admin.query("select count(*)::int as n from nyx.pages where title = 'Orphan page'")).rows[0].n).toBe(0);
    const mcp = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: id, decision: 'merge' }));
    expect(mcp.isError).toBe(true);
    const rj = await decide(ana, id, { decision: 'reject', note: 'They left.', revision: 1 });
    expect(rj.status).toBe(200); expect(rj.json.proposal.state).toBe('rejected');
  });
  it('a change from a proposer who was removed, and from one who was disabled', async () => {
    const mia = (await db.admin.query("insert into nyx.users (handle, display_name) values ('mia','Mia') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, mia]);
    const miaC = await new Client(api).signIn('mia');
    const page = await mkPage();
    const a = await mk(miaC, page);
    await db.admin.query('delete from nyx.team_members where user_id = $1', [mia]);
    const r = await decide(ana, a.id, { decision: 'approve', revision: 1 });
    expect(r.status).toBe(409); expect(r.json.error.code).toBe('proposer_left');
    expect((await db.admin.query('select version from nyx.pages where id = $1', [page])).rows[0].version).toBe(1);
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false)', [w.atlas, mia]);
    const b = await mk(miaC, page);
    expect((await decide(ana, b.id, { decision: 'approve', revision: 1 })).status).toBe(200); // present: fine
    const pb = await mkPage();
    const c = await mk(miaC, pb);
    await db.admin.query('update nyx.users set disabled = true where id = $1', [mia]);
    expect((await decide(ana, c.id, { decision: 'approve', revision: 1 })).json.error.code).toBe('proposer_left');
    await db.admin.query('update nyx.users set disabled = false where id = $1', [mia]);
  });
});

