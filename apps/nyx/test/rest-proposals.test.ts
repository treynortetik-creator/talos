import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, COMPANY_TEAM, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, uuid, type Api } from './api-helpers.ts';
import { FakeClock } from '../src/clock.ts';
import { runTool, nyxPropose, nyxReview } from '../src/tools.ts';
import { unifiedDiff } from '../src/diff.ts';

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
  it('a new page: the reviewer is a curator other than the proposer; Company too', async () => {
    const r = await ben.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: 'Weekend cover', body: 'Text', section: 'Phones', one_line: 'x', aliases: ['wc'] }, reason: 'r', source: SRC });
    expect(r.status).toBe(201);
    expect(r.json.proposal).toMatchObject({ kind: 'new_page', page: null, title: 'Weekend cover', reviewer: { id: w.ana }, base_version: null, current_version: null, page_moved: false });
    expect((await row(r.json.proposal.id)).section).toBe('Phones');
    const c = await cleo.post('/api/proposals', { new_page: { place: 'company' }, changes: { title: 'Policy', body: 'Text' }, reason: 'r', source: SRC });
    expect(c.status).toBe(201); expect(c.json.proposal).toMatchObject({ place: { kind: 'company', name: 'Company' }, reviewer: { id: w.ana } });
  });
  it('a named reviewer must be able to decide; the default falls back to the proposer when the proposer is the only curator', async () => {
    const page = await mkPage();
    expect((await mk(ben, page, { reviewer_id: w.ana })).reviewer.id).toBe(w.ana);
    for (const who of [w.cleo, w.ben, eveId, w.dev]) {
      const r = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC, reviewer_id: who });
      expect(r.status, who).toBe(422); expect(r.json.error.fields).toEqual([{ field: 'reviewer_id', code: 'not_allowed', message: expect.any(String) }]);
    }
    const r = await ana.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: 'Solo', body: 'b' }, reason: 'r', source: SRC });
    expect(r.json.proposal.reviewer.id).toBe(w.ana); // ana is the only curator: she is asked herself
    expect((await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC, reviewer_id: 'nope' })).status).toBe(422);
  });
  it('a page owner who is the proposer is asked; an owner who cannot decide any more is skipped for a curator', async () => {
    const mine = await mkPage({ owner: gusId });
    expect((await mk(gus, mine)).reviewer.id).toBe(gusId);
    const orphan = await addPage(db, { place: 'team', owner: w.dev, team: w.atlas, title: `Orphan ${++n}`, body: 'b' });
    expect((await mk(ben, orphan)).reviewer.id).toBe(w.ana);
  });
  it('422 with one entry per missing item; unknown fields; nothing at all to change', async () => {
    const page = await mkPage();
    const r = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' } });
    expect(r.status).toBe(422);
    expect(r.json.error.fields.map((f: any) => f.field).sort()).toEqual(['reason', 'source.date', 'source.text']);
    expect(r.json.error.fields.every((f: any) => f.code === 'required')).toBe(true);
    const bad: [Record<string, unknown>, string, string][] = [
      [{ colour: 'red' }, 'colour', 'unknown_field'],
      [{ changes: { body: 'x', extra: 1 } }, 'changes.extra', 'unknown_field'],
      [{ source: { text: 't', date: PAST, colour: 'red' } }, 'source.colour', 'unknown_field'],
      [{ source: { text: 't', date: '2026-13-40' } }, 'source.date', 'bad_format'],
      [{ reason: 'x'.repeat(2001) }, 'reason', 'too_long'],
      [{ changes: { title: 'a\nb' } }, 'changes.title', 'bad_format'],
      [{ base_version: undefined }, 'base_version', 'required'],
      [{ approve_now: 'yes' }, 'approve_now', 'bad_format'],
    ];
    for (const [patch, field, code] of bad) {
      const r2 = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC, ...patch });
      expect(r2.status, JSON.stringify(patch)).toBe(422);
      expect(r2.json.error.fields).toContainEqual({ field, code, message: expect.any(String) });
    }
    const same = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { one_line: 'old one line' }, reason: 'r', source: SRC });
    expect(same.status).toBe(422); expect(same.json.error.fields[0].field).toBe('changes');
    const np = await ben.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { one_line: 'x' }, reason: 'r', source: SRC });
    expect(np.json.error.fields.map((f: any) => f.field).sort()).toEqual(['changes.body', 'changes.title']);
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
  it('403 bad_origin on a cookie write; 401 signed out; no bearer', async () => {
    const page = await mkPage();
    const body = { page_id: page, base_version: 1, changes: { body: 'x' }, reason: 'r', source: SRC };
    for (const origin of [null, 'null', 'https://evil.example.com']) {
      const r = await ben.post('/api/proposals', body, { origin });
      expect(r.status, String(origin)).toBe(403); expect(r.json.error.code).toBe('bad_origin');
    }
    expect((await out.post('/api/proposals', body)).status).toBe(401);
    const tok = (await (await fetch(`${api.base}/dev/token?user=ben&scope=nyx`)).json()).token;
    expect((await out.post('/api/proposals', body, { headers: { authorization: `Bearer ${tok}` } })).status).toBe(401);
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals where page_id = $1', [page])).rows[0].n).toBe(0);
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
  it('ask on your own proposal is 422', async () => {
    const page = await mkPage({ owner: w.ana });
    const p = await mk(ana, page);
    const r = await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    expect(r.status).toBe(422); expect(r.json.error.fields[0]).toMatchObject({ field: 'decision', code: 'not_allowed' });
    expect((await row(p.id)).state).toBe('open');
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
  it('422: decision and revision are required and checked; note over 2000; unknown field', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    const cases: [object, string, string][] = [
      [{ revision: 1 }, 'decision', 'required'], [{ decision: 'merge', revision: 1 }, 'decision', 'bad_format'],
      [{ decision: 'approve' }, 'revision', 'required'], [{ decision: 'approve', revision: 'x' }, 'revision', 'bad_format'],
      [{ decision: 'approve', revision: 1, note: 'x'.repeat(2001) }, 'note', 'too_long'], [{ decision: 'approve', revision: 1, extra: 1 }, 'extra', 'unknown_field'],
    ];
    for (const [body, field, code] of cases) {
      const r = await decide(ana, p.id, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.json.error.fields).toContainEqual({ field, code, message: expect.any(String) });
    }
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
  it('404 for a malformed or unknown id; 403 bad_origin; 401', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    for (const id of ['nope', '00000000-0000-4000-8000-000000000000']) expect((await decide(ana, id, { decision: 'approve', revision: 1 })).status).toBe(404);
    for (const origin of [null, 'https://evil.example.com']) expect((await decide(ana, p.id, { decision: 'approve', revision: 1 }, { origin })).status).toBe(403);
    expect((await decide(out, p.id, { decision: 'approve', revision: 1 })).status).toBe(401);
    expect((await row(p.id)).state).toBe('open');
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
  it('409 version_conflict when the page moved while the question waited; the state stays', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    await patchPage(page, "body = 'moved'");
    const r = await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'a' });
    expect(r.status).toBe(409); expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 2 });
    expect((await row(p.id)).state).toBe('changes_requested');
  });
  it('an expired question cannot be answered', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    clock.set(T0 + 8 * DAY);
    const r = await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'late' });
    expect(r.status).toBe(409); expect(r.json.error.proposal.state).toBe('expired');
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
  it('from expired and from withdrawn; not from open or merged (409 already_decided)', async () => {
    const page = await mkPage();
    const a = await mk(ben, page);
    expect((await ben.post(`/api/proposals/${a.id}/resubmit`, {})).status).toBe(409);
    clock.set(T0 + 8 * DAY);
    const fromExpired = await ben.post(`/api/proposals/${a.id}/resubmit`, {});
    expect(fromExpired.status).toBe(201); expect(fromExpired.json.proposal).toMatchObject({ replaces: a.id, expires_at: iso(T0 + 15 * DAY), state: 'open' });
    expect((await row(a.id)).state).toBe('open'); // an expired original is not rewritten here
    const b = await mk(ben, page);
    await ben.post(`/api/proposals/${b.id}/withdraw`, {});
    expect((await ben.post(`/api/proposals/${b.id}/resubmit`, {})).status).toBe(201);
    const c = await mk(ana, page, { reviewer_id: w.ana });
    await decide(ana, c.id, { decision: 'approve', revision: 1 });
    const merged = await ana.post(`/api/proposals/${c.id}/resubmit`, {});
    expect(merged.status).toBe(409); expect(merged.json.error.code).toBe('already_decided');
  });
  it('409 version_conflict when the page moved: nothing is created and the old one is untouched', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    await patchPage(page, "body = 'moved'");
    const before = (await db.admin.query('select count(*)::int as n from nyx.proposals')).rows[0].n;
    const r = await ben.post(`/api/proposals/${p.id}/resubmit`, {});
    expect(r.status).toBe(409); expect(r.json.error).toMatchObject({ code: 'version_conflict', current_version: 2 });
    expect((await db.admin.query('select count(*)::int as n from nyx.proposals')).rows[0].n).toBe(before);
    expect((await row(p.id)).state).toBe('changes_requested');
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
  it('while open or asking only: 409 once decided or expired', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'reject', note: 'no', revision: 1 });
    const r = await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana });
    expect(r.status).toBe(409); expect(r.json.error.code).toBe('already_decided');
    const q = await mk(ben, page);
    clock.set(T0 + 9 * DAY);
    expect((await ana.req('PUT', `/api/proposals/${q.id}/reviewer`, { reviewer_id: w.ana })).status).toBe(409);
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

describe('GET /api/proposals/:id', () => {
  it('shape: the proposal, base, proposed, diff, current', async () => {
    const page = await mkPage({ title: 'Refund limits', body: 'Refunds over 500 need a second person.\nWho: Ana, Ben.\n' });
    const p = await mk(ben, page, { changes: { one_line: 'Who signs off, and up to what limit.', body: 'Refunds over 800 need a second person.\nWho: Ana, Ben.\n', aliases: ['alias', 'second'] } });
    const r = await ana.get(`/api/proposals/${p.id}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(Object.keys(r.json).sort()).toEqual(['base', 'current', 'diff', 'proposal', 'proposed']);
    expect(r.json.proposal).toMatchObject({ id: p.id, state: 'open', decide_as: ['curator'], can: { decide: true, hand_on: true, withdraw: false } });
    expect(r.json.base).toEqual({ version: 1, title: 'Refund limits', one_line: 'old one line', aliases: ['alias'], body: 'Refunds over 500 need a second person.\nWho: Ana, Ben.\n', links: [] });
    expect(r.json.proposed).toEqual({ title: null, one_line: 'Who signs off, and up to what limit.', aliases: ['alias', 'second'], body: 'Refunds over 800 need a second person.\nWho: Ana, Ben.\n', section: null, source: SRC_OUT, review_by: null, links: [] });
    expect(r.json.diff.fields).toEqual([
      { field: 'one_line', before: 'old one line', after: 'Who signs off, and up to what limit.' },
      { field: 'aliases', before: ['alias'], after: ['alias', 'second'] },
      { field: 'source', before: { text: 'handbook', link: null, date: PAST }, after: SRC_OUT },
    ]);
    expect(r.json.diff.body).toEqual({
      format: 'unified', added_lines: 1, removed_lines: 1,
      text: '--- base (version 1)\n+++ proposed\n@@ -1,2 +1,2 @@\n-Refunds over 500 need a second person.\n+Refunds over 800 need a second person.\n Who: Ana, Ben.\n',
    });
    expect(r.json.current).toBeNull();
    await patchPage(page, "body = 'Changed by someone.'");
    const moved = (await ana.get(`/api/proposals/${p.id}`)).json;
    expect(moved.proposal).toMatchObject({ page_moved: true, base_version: 1, current_version: 2 });
    expect(moved.current).toMatchObject({ id: page, body: 'Changed by someone.', version: 2 });
    expect(moved.base.body).toBe('Refunds over 500 need a second person.\nWho: Ana, Ben.\n'); // read from the version history
  });
  it('a new page: base is null, every field is a before-null change, the body diff is all additions', async () => {
    const r0 = await ben.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: 'Weekend cover', body: 'a\nb\n' }, reason: 'r', source: SRC });
    const r = await ana.get(`/api/proposals/${r0.json.proposal.id}`);
    expect(r.json.base).toBeNull(); expect(r.json.current).toBeNull();
    expect(r.json.diff.fields).toEqual([{ field: 'title', before: null, after: 'Weekend cover' }, { field: 'source', before: null, after: SRC_OUT }]);
    expect(r.json.diff.body).toEqual({ format: 'unified', added_lines: 2, removed_lines: 0, text: '--- (new page)\n+++ proposed\n@@ -0,0 +1,2 @@\n+a\n+b\n' });
  });
  it('links in the text are resolved for the reader', async () => {
    const target = await addPage(db, { place: 'team', owner: gusId, team: w.atlas, title: 'Link target page', body: 'x' });
    const page = await mkPage();
    const p = await mk(ben, page, { changes: { body: 'See [[Link target page]] and [[Nothing here]].' } });
    const r = await ana.get(`/api/proposals/${p.id}`);
    expect(r.json.proposed.links).toEqual([{ raw: 'Link target page', id: target }]);
  });
  it('404 for an outsider, a malformed and an unknown id (never told apart); 401', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    const answers = [];
    for (const id of [p.id, 'nope', '00000000-0000-4000-8000-000000000000']) {
      const r = await cleo.get(`/api/proposals/${id}`);
      expect(r.status, id).toBe(404); answers.push(JSON.stringify(r.json));
    }
    expect(new Set(answers).size).toBe(1);
    expect((await out.get(`/api/proposals/${p.id}`)).status).toBe(401);
    expect((await ben.get(`/api/proposals/${p.id}`)).json.proposal.can).toEqual({ withdraw: true, decide: false, answer: false, resubmit: false, hand_on: false });
  });
  it('the unified diff: context, several hunks, no change', () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const b = a.replace('line 2\n', 'line two\n').replace('line 18\n', 'line eighteen\n');
    const d = unifiedDiff(a, b, 'a', 'b');
    expect(d.text).toBe('--- a\n+++ b\n@@ -1,5 +1,5 @@\n line 1\n-line 2\n+line two\n line 3\n line 4\n line 5\n@@ -15,6 +15,6 @@\n line 15\n line 16\n line 17\n-line 18\n+line eighteen\n line 19\n line 20\n');
    expect(unifiedDiff('x\n', 'x\n', 'a', 'b')).toEqual({ format: 'unified', added_lines: 0, removed_lines: 0, text: '' });
  });
});

describe('GET /api/proposals: lists and counts', () => {
  it('views, counts, filters, order, paging and the 400s', async () => {
    await db.admin.query('delete from nyx.proposal_events'); await db.admin.query('delete from nyx.proposals');
    const page = await mkPage();
    const other = await addPage(db, { place: 'company', owner: w.ana, title: `Co ${++n}`, body: 'b', source: 'h', source_date: PAST });
    clock.set(T0); const p1 = await mk(ben, page);
    clock.set(T0 + 1000); const p2 = await mk(ben, page);
    clock.set(T0 + 2000); const p3 = await mk(cleo, other, { reviewer_id: w.ana });
    clock.set(T0 + 3000); const p4 = await mk(ana, page, { reviewer_id: w.ana }); // her own, and she is the asked person
    await decide(ana, p2.id, { decision: 'reject', note: 'n', revision: 1 });
    clock.set(T0 + 4000);
    const ids = (r: any) => r.json.items.map((x: any) => x.id);
    const waiting = await ana.get('/api/proposals');
    expect(waiting.status).toBe(200);
    expect(waiting.headers.get('cache-control')).toBe('private, no-store');
    expect(waiting.json.counts).toEqual({ waiting: 3, mine: 1, decided: 1 });
    expect(ids(waiting)).toEqual([p1.id, p3.id, p4.id]); // oldest first; her own is in because she is the asked person
    expect(waiting.json.next_cursor).toBeNull();
    expect(waiting.json.items[0]).toMatchObject({ id: p1.id, kind: 'change', state: 'open', decide_as: ['curator'], waiting_days: 0, reviewer: { id: gusId } });
    expect((await ana.get('/api/me')).json.reviews_waiting).toBe(3);
    expect(ids(await ana.get('/api/proposals?view=mine'))).toEqual([p4.id]);
    expect(ids(await ana.get('/api/proposals?view=decided'))).toEqual([p2.id]);
    expect(ids(await ana.get('/api/proposals?view=all')).sort()).toEqual([p1.id, p2.id, p3.id, p4.id].sort());
    expect(ids(await ana.get('/api/proposals?view=all&sort=-created'))).toEqual([p4.id, p3.id, p2.id, p1.id]);
    expect(ids(await ana.get('/api/proposals?view=all&state=rejected,merged'))).toEqual([p2.id]);
    expect(ids(await ana.get('/api/proposals?view=all&place=company'))).toEqual([p3.id]);
    expect(ids(await ana.get(`/api/proposals?view=all&page_id=${other}`))).toEqual([p3.id]);
    expect((await ana.get('/api/proposals?view=all&state=rejected')).json.counts).toEqual(waiting.json.counts); // counts ignore the filters
    // ben sees only his own; cleo only hers; gus (owner of the page) is a decider on the Atlas ones
    expect(ids(await ben.get('/api/proposals?view=all')).sort()).toEqual([p1.id, p2.id].sort());
    expect(ids(await ben.get('/api/proposals?view=waiting'))).toEqual([]);
    expect(ids(await ben.get('/api/proposals?view=mine')).sort()).toEqual([p1.id, p2.id].sort());
    expect(ids(await cleo.get('/api/proposals?view=all'))).toEqual([p3.id]);
    expect(ids(await gus.get('/api/proposals'))).toEqual([p1.id, p4.id]);
    const first = await ana.get('/api/proposals?view=all&limit=2');
    expect(first.json.items).toHaveLength(2); expect(first.json.next_cursor).toBeTruthy();
    const second = await ana.get(`/api/proposals?view=all&limit=2&cursor=${first.json.next_cursor}`);
    expect(second.json.items).toHaveLength(2); expect(second.json.next_cursor).toBeNull();
    for (const q of ['view=nope', 'state=bogus', 'place=mine', 'page_id=x', 'sort=title', 'limit=0', 'limit=101', 'cursor=garbage', 'x=1', `view=all&limit=3&cursor=${first.json.next_cursor}`]) {
      expect((await ana.get(`/api/proposals?${q}`)).status, q).toBe(400);
    }
    expect((await out.get('/api/proposals')).status).toBe(401);
    // waiting_days counts whole days since the later of created_at and the last answer
    clock.set(T0 + 3 * DAY + 5000);
    expect((await ana.get('/api/proposals')).json.items.map((x: any) => x.waiting_days)).toEqual([3, 3, 3]);
    // an expired proposal is not waiting and shows as expired under all
    clock.set(T0 + 9 * DAY);
    expect((await ana.get('/api/proposals')).json.counts.waiting).toBe(0);
    expect((await ana.get('/api/proposals?view=all&state=expired')).json.items).toHaveLength(3);
    expect((await ana.get('/api/me')).json.reviews_waiting).toBe(0);
  });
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
  it('the same proposal through nyx_propose and POST /api/proposals is stored the same way', async () => {
    const page = await mkPage({ title: 'Agree page' });
    const rc = await new Client(real).signIn('ben');
    const viaRest = await rc.post('/api/proposals', { page_id: page, base_version: 1, changes: { body: 'Same text.\n', section: 'Phones' }, reason: 'why', source: SRC });
    expect(viaRest.status).toBe(201);
    const text = (await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, {
      place: 'team', page_id: page, changes: { body: 'Same text.\n', section: 'Phones' }, reason: 'why', source: SRC.text, source_date: SRC.date }))).text;
    const mcpId = /Proposal ([0-9a-f-]{36}) is open/.exec(text)![1];
    const cols = 'page_id, place, team_id, base_version, title, one_line, aliases, body, section, reason, source, source_date, proposer, reviewer_id, state, revision, replaces_id';
    const a = (await db.admin.query(`select ${cols}, expires_at - created_at as ttl from nyx.proposals where id = $1`, [viaRest.json.proposal.id])).rows[0];
    const b = (await db.admin.query(`select ${cols}, expires_at - created_at as ttl from nyx.proposals where id = $1`, [mcpId])).rows[0];
    expect(a).toEqual(b);
    expect(a.reviewer_id).toBe(gusId);
    expect(a.ttl).toEqual({ days: 7 });
    const aud = (await db.admin.query("select user_id, action, place, page_id, detail from nyx.audit_log where action = 'propose' and proposal_id = any ($1)", [[viaRest.json.proposal.id, mcpId]])).rows;
    expect(aud).toHaveLength(2); expect(aud[0]).toEqual(aud[1]);
    // the same default reviewer for a new page, and the same refusal when nobody can be asked
    const np = await rc.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: 'Agree new', body: 'b' }, reason: 'r', source: SRC });
    const t2 = (await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, { place: 'team', new: true, team: 'Atlas', changes: { title: 'Agree new', body: 'b' }, reason: 'r', source: SRC.text, source_date: SRC.date }))).text;
    const id2 = /Proposal ([0-9a-f-]{36})/.exec(t2)![1];
    expect((await row(id2)).reviewer_id).toBe(np.json.proposal.reviewer.id);
  });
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
  it('the database function itself refuses a blank note', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    const { as } = await import('./helpers.ts');
    await expect(as(db, w.ana, "select nyx.reject_proposal($1, ' ')", [p.id])).rejects.toThrow(/reason is required/);
    await expect(as(db, w.ana, 'select nyx.reject_proposal($1, null)', [p.id])).rejects.toThrow(/reason is required/);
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
  it('an expired copy that was not swept yet does not block the next send', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await ben.post(`/api/proposals/${p.id}/withdraw`, {});
    const first = await ben.post(`/api/proposals/${p.id}/resubmit`, {});
    clock.set(T0 + 8 * DAY);
    expect((await ben.post(`/api/proposals/${p.id}/resubmit`, {})).status).toBe(201);
    expect((await row(first.json.proposal.id)).state).toBe('expired');
  });
  it('the unique index is the backstop: a second live copy cannot be written by anyone', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await ben.post(`/api/proposals/${p.id}/withdraw`, {});
    await ben.post(`/api/proposals/${p.id}/resubmit`, {});
    await expect(db.admin.query(
      `insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer, replaces_id)
       values ($1,'team',$2,1,'x','r','s',$3,$4,$5)`, [page, w.atlas, PAST, w.ben, p.id])).rejects.toThrow(/proposals_one_live_resubmit/);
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
  it('"sent again" must name the inserter\'s own proposal on the same page, and one that can be sent again', async () => {
    const page = await mkPage(); const other = await mkPage();
    const mineOpen = await mk(ben, page);
    const anas = await mk(ana, page, { reviewer_id: w.ana });
    await ben.post(`/api/proposals/${mineOpen.id}/withdraw`, {});
    await ana.post(`/api/proposals/${anas.id}/withdraw`, {});
    await expect(ins(w.ben, 'replaces_id', [page, w.atlas, PAST, w.ben, anas.id], '$5')).rejects.toThrow(/cannot be sent again/); // someone else's
    await expect(ins(w.ben, 'replaces_id', [other, w.atlas, PAST, w.ben, mineOpen.id], '$5')).rejects.toThrow(/cannot be sent again/); // another page
    const live = await mk(ben, page);
    await expect(ins(w.ben, 'replaces_id', [page, w.atlas, PAST, w.ben, live.id], '$5')).rejects.toThrow(/cannot be sent again/); // still open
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

describe('the decider column is decided_by', () => {
  it('proposals has decided_by and reviewer_id, and no column called reviewer', async () => {
    const cols = (await db.admin.query("select column_name from information_schema.columns where table_schema = 'nyx' and table_name = 'proposals'")).rows.map((r) => r.column_name);
    expect(cols).toContain('decided_by'); expect(cols).toContain('reviewer_id'); expect(cols).not.toContain('reviewer');
  });
});

describe('nits', () => {
  it('a huge diff is not worked out: "too large to show", fast', () => {
    const a = Array.from({ length: 6000 }, (_, i) => `a${i}`).join('\n'); const b = Array.from({ length: 6000 }, (_, i) => `b${i}`).join('\n');
    const t = performance.now(); const d = unifiedDiff(a, b, 'x', 'y');
    expect(performance.now() - t).toBeLessThan(100);
    expect(d.text).toBe('The change is too large to show.');
    const mid = unifiedDiff(Array.from({ length: 2000 }, (_, i) => `a${i}`).join('\n'), Array.from({ length: 2000 }, (_, i) => `b${i}`).join('\n'), 'x', 'y');
    expect(mid.text).toBe('The change is too large to show.'); // 4M cells: over the table cap
    expect(unifiedDiff('a\nb\n', 'a\nc\n', 'x', 'y').text).toContain('+c');
  });
  it('the MCP review list hides a proposal that expired but was not swept yet; show says expired', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    const list = async () => (await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, {}))).text;
    expect(await list()).toContain(p.id);
    await db.admin.query("update nyx.proposals set expires_at = '2001-01-01' where id = $1", [p.id]);
    expect(await list()).not.toContain(p.id);
    expect((await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: p.id }))).text).toContain('State: expired');
  });
  it('a blank title is a 422 (a new page, a change, an answer)', async () => {
    const page = await mkPage();
    for (const title of ['', '   ']) {
      const np = await ben.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title, body: 'b' }, reason: 'r', source: SRC });
      expect(np.status, `new ${JSON.stringify(title)}`).toBe(422); expect(np.json.error.fields.map((f: any) => f.field)).toContain('changes.title');
      const ch = await ben.post('/api/proposals', { page_id: page, base_version: 1, changes: { title, body: 'x' }, reason: 'r', source: SRC });
      expect(ch.status, `change ${JSON.stringify(title)}`).toBe(422);
    }
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'q', revision: 1 });
    const an = await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'a', changes: { title: ' ' } });
    expect(an.status).toBe(422); expect(an.json.error.fields[0].field).toBe('changes.title');
  });
  it('approve stamps checked_date and review_by from the approver\'s own date', async () => {
    const zones = ['Pacific/Kiritimati', 'Pacific/Honolulu'];
    const dateIn = (z: string) => new Intl.DateTimeFormat('en-CA', { timeZone: z }).format(new Date());
    const utc = new Date().toISOString().slice(0, 10);
    const zone = zones.find((z) => dateIn(z) !== utc)!; // one of the two is always on another date than UTC
    const day = (z: string) => dateIn(z);
    const tz = await new Client(api).signIn('ana');
    expect((await tz.put('/api/settings', { time_zone: zone })).status).toBe(200);
    const page = await mkPage();
    const p = await mk(ben, page);
    const r = await decide(tz, p.id, { decision: 'approve', revision: 1 });
    expect(r.status).toBe(200);
    const pg = (await db.admin.query("select checked_date::text as c, (review_by - checked_date) as d from nyx.pages where id = $1", [page])).rows[0];
    expect(pg.c).toBe(day(zone)); expect(pg.c).not.toBe(utc); expect(pg.d).toBe(180); // approval is a check: no review_by given, so approve day + 180
    const np = await tz.post('/api/proposals', { new_page: { place: 'team', team_id: w.atlas }, changes: { title: `Zoned ${++n}`, body: 'b' }, reason: 'r', source: SRC, approve_now: true });
    const made = (await db.admin.query('select checked_date::text as c, (review_by - checked_date) as d from nyx.pages where id = $1', [np.json.merged.page_id])).rows[0];
    expect(made.c).toBe(day(zone)); expect(made.d).toBe(180); // a new page with no review_by: approve day + 180
    await tz.put('/api/settings', { time_zone: 'UTC' });
  });
  it('ask, answer and hand on write audit rows with ids only', async () => {
    const page = await mkPage();
    const p = await mk(ben, page);
    await decide(ana, p.id, { decision: 'ask', note: 'secret question text', revision: 1 });
    await ben.post(`/api/proposals/${p.id}/answer`, { answer: 'secret answer text' });
    await ana.req('PUT', `/api/proposals/${p.id}/reviewer`, { reviewer_id: w.ana });
    const rows = (await db.admin.query("select user_id, action, place, page_id, proposal_id, detail from nyx.audit_log where proposal_id = $1 and action in ('ask','answer','hand_on') order by id", [p.id])).rows;
    expect(rows.map((r) => [r.action, r.user_id])).toEqual([['ask', w.ana], ['answer', w.ben], ['hand_on', w.ana]]);
    for (const r of rows) { expect(r).toMatchObject({ place: 'team', page_id: page, proposal_id: p.id, detail: {} }); expect(JSON.stringify(r)).not.toContain('secret'); }
  });
});
