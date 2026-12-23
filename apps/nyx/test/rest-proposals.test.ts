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
  it('approve applies only the fields that are not null, bumps the version, and tells the owner', async () => {
    const page = await mkPage({ title: 'Keep title' });
    const p = await mk(ben, page, { changes: { body: 'Only the body.\n', section: 'Phones' } });
    const r = await decide(ana, p.id, { decision: 'approve', note: 'Looks right.', revision: 1 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.merged).toEqual({ page_id: page, version: 2, self_approved: false });
    expect(r.json.proposal).toMatchObject({
      state: 'merged', note: 'Looks right.', decided_by: { id: w.ana, is_me: true }, decided_as: 'curator', self_approved: false, owner_told: true,
      decide_as: ['curator'], can: { withdraw: false, decide: false, answer: false, resubmit: false, hand_on: false },
    });
    expect(r.json.proposal.events.map((e: any) => e.kind)).toEqual(['created', 'approved']);
    const pg = (await db.admin.query('select * from nyx.pages where id = $1', [page])).rows[0];
    expect(pg).toMatchObject({ title: 'Keep title', one_line: 'old one line', aliases: ['alias'], body: 'Only the body.\n', section: 'Phones', source: 'Finance meeting', version: 2 });
    expect(pg.review_by).not.toBeNull();
    expect((await db.admin.query("select detail from nyx.audit_log where action = 'merge' and proposal_id = $1", [p.id])).rows[0].detail).toMatchObject({ self_merge: false, version: 2 });
  });
  it('any owner or curator may decide, not only the asked person (the owner here, the curator above)', async () => {
    const page = await mkPage();
    const p = await mk(ben, page, { reviewer_id: w.ana });
    const r = await decide(gus, p.id, { decision: 'approve', revision: 1 });
    expect(r.status).toBe(200); expect(r.json.proposal).toMatchObject({ decided_by: { id: gusId }, decided_as: 'owner', reviewer: { id: w.ana }, owner_told: false });
  });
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
  it('a self-approval is flagged: in the answer, the audit row and the page history', async () => {
    const page = await mkPage({ owner: w.ana });
    const p = await mk(ana, page);
    const r = await decide(ana, p.id, { decision: 'approve', revision: 1 });
    expect(r.status).toBe(200);
    expect(r.json.merged.self_approved).toBe(true);
    expect(r.json.proposal).toMatchObject({ self_approved: true, owner_told: false, decided_by: { id: w.ana } });
    expect((await db.admin.query("select detail from nyx.audit_log where action = 'merge' and proposal_id = $1", [p.id])).rows[0].detail.self_merge).toBe(true);
    expect((await ana.get(`/api/pages/${page}`)).json.last_change).toMatchObject({ version: 2, self_approved: true });
  });
  it('ask: the proposal becomes changes_requested with the question; only reject is accepted after; a reject needs its reason', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    expect((await decide(ana, p.id, { decision: 'ask', revision: 1 })).status).toBe(422); // a question needs words
    const a = await decide(ana, p.id, { decision: 'ask', note: 'Before or after tax?', revision: 1 });
    expect(a.status).toBe(200); expect(a.json.merged).toBeNull();
    expect(a.json.proposal).toMatchObject({ state: 'changes_requested', note: 'Before or after tax?', can: { decide: true, answer: false, withdraw: false, resubmit: false } }); // the proposer withdraws, not the decider
    expect(a.json.proposal.events.at(-1)).toMatchObject({ kind: 'asked', note: 'Before or after tax?', by: { id: w.ana } });
    const again = await decide(ana, p.id, { decision: 'approve', revision: 1 });
    expect(again.status).toBe(409); expect(again.json.error.code).toBe('already_decided'); expect(again.json.error.proposal.state).toBe('changes_requested');
    expect((await decide(ana, p.id, { decision: 'ask', note: 'again', revision: 1 })).status).toBe(409);
    expect((await decide(ana, p.id, { decision: 'reject', revision: 1 })).status).toBe(422);
    expect((await decide(ana, p.id, { decision: 'reject', note: '   ', revision: 1 })).status).toBe(422);
    const rj = await decide(ana, p.id, { decision: 'reject', note: 'No answer in time.', revision: 1 });
    expect(rj.status).toBe(200);
    expect(rj.json.proposal).toMatchObject({ state: 'rejected', note: 'No answer in time.', decided_as: 'curator', decided_by: { id: w.ana } });
    expect((await db.admin.query('select body from nyx.pages where id = $1', [page])).rows[0].body).toBe('Line one.\nLine two.\n');
  });
  it('reject without a reason is a 422; with one it is final', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    for (const body of [{ decision: 'reject', revision: 1 }, { decision: 'reject', note: '', revision: 1 }, { decision: 'reject', note: 5, revision: 1 }]) {
      const r = await decide(ana, p.id, body);
      expect(r.status, JSON.stringify(body)).toBe(422); expect(r.json.error.fields[0].field).toBe('note');
    }
    expect((await row(p.id)).state).toBe('open');
    const ok = await decide(ana, p.id, { decision: 'reject', note: 'Not now.', revision: 1 });
    expect(ok.json.proposal).toMatchObject({ state: 'rejected', note: 'Not now.' });
    const late = await decide(ana, p.id, { decision: 'approve', revision: 1 });
    expect(late.status).toBe(409); expect(late.json.error.code).toBe('already_decided'); expect(late.json.error.proposal).toMatchObject({ state: 'rejected', decided_by: { id: w.ana } });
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
  it('only the proposer (403); only while changes_requested (409 already_decided); 422 fields', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    expect((await ana.post(`/api/proposals/${p.id}/answer`, { answer: 'a' })).status).toBe(403);
    expect((await cleo.post(`/api/proposals/${p.id}/answer`, { answer: 'a' })).status).toBe(404);
    const open = await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'a' });
    expect(open.status).toBe(409); expect(open.json.error.code).toBe('already_decided'); expect(open.json.error.proposal.state).toBe('open');
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    const cases: [object, string, string][] = [
      [{}, 'answer', 'required'], [{ answer: '' }, 'answer', 'required'], [{ answer: 'a'.repeat(2001) }, 'answer', 'too_long'],
      [{ answer: 'a', extra: 1 }, 'extra', 'unknown_field'], [{ answer: 'a', changes: { title: 'x\ny' } }, 'changes.title', 'bad_format'],
      [{ answer: 'a', source: { text: 't' } }, 'source.date', 'required'],
    ];
    for (const [body, field, code] of cases) {
      const r = await ben.post(`/api/proposals/${p.id}/answer`, body);
      expect(r.status, JSON.stringify(body)).toBe(422); expect(r.json.error.fields).toContainEqual({ field, code, message: expect.any(String) });
    }
    expect((await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'a' }, { origin: null })).status).toBe(403);
    expect((await out.post(`/api/proposals/${p.id}/answer`, { answer: 'a' })).status).toBe(401);
    expect((await row(p.id)).state).toBe('changes_requested');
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
  it('403 for anyone but the proposer; 404 outsider; 422 bad reviewer; bad_origin; 401', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await ben.post(`/api/proposals/${p.id}/withdraw`, {});
    expect((await ana.post(`/api/proposals/${p.id}/resubmit`, {})).status).toBe(403);
    expect((await cleo.post(`/api/proposals/${p.id}/resubmit`, {})).status).toBe(404);
    const bad = await ben.post(`/api/proposals/${p.id}/resubmit`, { reviewer_id: w.cleo });
    expect(bad.status).toBe(422); expect(bad.json.error.fields[0]).toMatchObject({ field: 'reviewer_id', code: 'not_allowed' });
    expect((await ben.post(`/api/proposals/${p.id}/resubmit`, { colour: 1 })).status).toBe(422);
    expect((await ben.post(`/api/proposals/${p.id}/resubmit`, {}, { origin: null })).status).toBe(403);
    expect((await out.post(`/api/proposals/${p.id}/resubmit`, {})).status).toBe(401);
  });
});

describe('PUT /api/proposals/:id/reviewer', () => {
  it('a decider hands it on; the expiry does not move; the event is recorded', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    clock.set(T0 + 2 * DAY);
    const r = await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ id: p.id, reviewer: { id: w.ana, is_me: true }, expires_at: iso(T0 + 7 * DAY), state: 'open' });
    expect(r.json.events.at(-1)).toMatchObject({ kind: 'handed_on', by: { id: w.ana } });
    const back = await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: gusId });
    expect(back.json.reviewer.id).toBe(gusId);
  });
  it('the new person must be able to decide (422 not_allowed); the asked person may hand on; the proposer and outsiders may not', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    for (const who of [w.cleo, w.ben, eveId, w.dev]) {
      const r = await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: who });
      expect(r.status, who).toBe(422); expect(r.json.error.fields[0]).toMatchObject({ field: 'reviewer_id', code: 'not_allowed' });
    }
    expect((await gus.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana })).status).toBe(200); // asked, and the owner
    expect((await ben.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana })).status).toBe(403);
    expect((await cleo.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana })).status).toBe(404);
    for (const body of [{}, { reviewer_id: 'x' }, { reviewer_id: w.ana, y: 1 }]) expect((await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, body)).status).toBe(422);
    expect((await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana }, { origin: null })).status).toBe(403);
    expect((await out.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana })).status).toBe(401);
  });
});

describe('POST /api/proposals/:id/withdraw', () => {
  it('the proposer withdraws an open one and one that asked a question', async () => {
    const page = await mkPage();
    const a = await mk(ben, page);
    const r = await ben.post(`/api/proposals/${a.id}/withdraw`, {});
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ id: a.id, state: 'withdrawn', can: { withdraw: false, resubmit: true } });
    expect(r.json.events.at(-1)).toMatchObject({ kind: 'withdrawn', by: { id: w.ben } });
    const b = await mk(ben, page);
    await decide(ana, b.id, { decision: 'ask', note: 'q', revision: 1 });
    expect((await ben.post(`/api/proposals/${b.id}/withdraw`, {})).json.state).toBe('withdrawn');
  });
  it('403 for a decider who is not the proposer; 404 outsider; 409 once final; 422 body; bad_origin; 401', async () => {
    const page = await mkPage();
    const a = await mk(ben, page);
    expect((await ana.post(`/api/proposals/${a.id}/withdraw`, {})).status).toBe(403);
    expect((await cleo.post(`/api/proposals/${a.id}/withdraw`, {})).status).toBe(404);
    expect((await ben.post(`/api/proposals/${a.id}/withdraw`, { x: 1 })).status).toBe(422);
    expect((await ben.post(`/api/proposals/${a.id}/withdraw`, {}, { origin: null })).status).toBe(403);
    expect((await out.post(`/api/proposals/${a.id}/withdraw`, {})).status).toBe(401);
    expect((await row(a.id)).state).toBe('open');
    await decide(ana, a.id, { decision: 'reject', note: 'n', revision: 1 });
    const r = await ben.post(`/api/proposals/${a.id}/withdraw`, {});
    expect(r.status).toBe(409); expect(r.json.error).toMatchObject({ code: 'already_decided', proposal: { state: 'rejected' } });
    const e = await mk(ben, page);
    clock.set(T0 + 8 * DAY);
    expect((await ben.post(`/api/proposals/${e.id}/withdraw`, {})).status).toBe(409);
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

describe('GET /api/proposals: lists and counts', () => {
  it('/api/start carries the same rows: reviews and suggestions', async () => {
    await db.admin.query('delete from nyx.proposal_events'); await db.admin.query('delete from nyx.proposals');
    const page = await mkPage();
    const p = await mk(ben, page);
    const a = (await ana.get('/api/start')).json; const b = (await ben.get('/api/start')).json;
    expect(a.reviews.total).toBe(1); expect(a.reviews.items[0]).toMatchObject({ id: p.id, state: 'open', reviewer: { id: gusId }, expires_at: iso(T0 + 7 * DAY), decide_as: ['curator'] });
    expect(b.reviews.total).toBe(0); expect(b.suggestions.items[0]).toMatchObject({ id: p.id, state: 'open', decide_as: [] });
    await decide(ana, p.id, { decision: 'reject', note: 'No', revision: 1 });
    expect((await ben.get('/api/start')).json.suggestions.items[0]).toMatchObject({ state: 'rejected', note: 'No', decided_by: { id: w.ana } });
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

// ---------------------------------------------------------------- tier 1 review fixes
describe('S2: a reject needs a reason, through every door', () => {
  it('nyx_review reject without a note (or a blank one) is refused, from open and from changes_requested; with one it works', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    for (const note of [undefined, '', '   ']) {
      const r = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: p.id, decision: 'reject', ...(note === undefined ? {} : { note }) }));
      expect(r.isError, String(note)).toBe(true);
    }
    expect((await row(p.id)).state).toBe('open');
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    const blank = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: p.id, decision: 'reject' }));
    expect(blank.isError).toBe(true); expect((await row(p.id)).state).toBe('changes_requested');
    const ok = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: p.id, decision: 'reject', note: 'No longer needed.' }));
    expect(ok.isError).toBeUndefined();
    expect(await row(p.id)).toMatchObject({ state: 'rejected', review_note: 'No longer needed.', decided_by: w.ana });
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
  it('in parallel: five at once make exactly one copy', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await ben.post(`/api/proposals/${p.id}/withdraw`, {});
    const rs = await Promise.all(Array.from({ length: 5 }, () => ben.post(`/api/proposals/${p.id}/resubmit`, {})));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals where replaces_id = $1', [p.id])).rows[0].n).toBe(1);
  });
});

describe('S4: the database fixes what a new proposal may carry', () => {
  const ins = (who: string, cols: string, vals: unknown[], marks: string) =>
    (async () => { const { as } = await import('./helpers.ts'); return as(db, who, `insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer, ${cols}) values ($1,'team',$2,1,'x','r','s',$3,$4, ${marks}) returning *`, vals); })();
  it('expiry, revision, decision fields and creation time are set by the database whatever the insert says', async () => {
    const page = await mkPage();
    const r = (await ins(w.ben, 'expires_at, revision, created_at, decided_as, owner_notified_at, review_note, decided_by, decided_at',
      [page, w.atlas, PAST, w.ben, '9999-01-01', 77, '2001-01-01', 'owner', '2001-01-01', 'a note', w.ana, '2001-01-01'], '$5,$6,$7,$8,$9,$10,$11,$12')).rows[0];
    expect(r.revision).toBe(1); expect(r.decided_as).toBeNull(); expect(r.owner_notified_at).toBeNull(); expect(r.review_note).toBeNull();
    expect(r.decided_by).toBeNull(); expect(r.decided_at).toBeNull();
    expect(new Date(r.expires_at).getTime() - new Date(r.created_at).getTime()).toBe(7 * DAY);
    expect(new Date(r.created_at).getUTCFullYear()).toBeGreaterThan(2020);
  });
  it('the person asked must be able to decide here (an outsider, a plain member, a disabled person are refused)', async () => {
    const page = await mkPage();
    for (const who of [w.cleo, w.ben, eveId, w.dev]) {
      await expect(ins(w.ben, 'reviewer_id', [page, w.atlas, PAST, w.ben, who], '$5'), who).rejects.toThrow(/cannot decide/);
    }
    expect((await ins(w.ben, 'reviewer_id', [page, w.atlas, PAST, w.ben, w.ana], '$5')).rowCount).toBe(1);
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

