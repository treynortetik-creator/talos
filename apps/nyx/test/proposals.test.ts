import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, expectDbError, seedWorld, PAST, PAST2, type TestDb, type World } from './helpers.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });

const propose = async (who: string, o: { page?: string | null; place?: string; team?: string | null; base?: number | null; title?: string; body?: string }) =>
  (await as(db, who,
    `insert into nyx.proposals (page_id, place, team_id, base_version, title, body, reason, source, source_date, proposer)
     values ($1,$2,$3,$4,$5,$6,'because','field notes',$7,$8) returning id`,
    [o.page ?? null, o.place ?? 'team', o.team === undefined ? w.atlas : o.team, o.base ?? null, o.title ?? 'New title', o.body ?? null, PAST2, who])).rows[0].id as string;

const queue = (who: string) => as(db, who,
  "select id from nyx.proposals where state='open' and nyx.can_review(place, team_id, page_id)").then((r) => r.rows.map((x) => x.id as string));

describe('propose and review queue', () => {
  it('shows an open proposal to the page owner and curators only', async () => {
    const owner = (await db.admin.query("insert into nyx.users (handle, display_name) values ('gus','Gus') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id) values ($1,$2)', [w.atlas, owner]);
    const page = await addPage(db, { place: 'team', owner, team: w.atlas, title: 'Glaze rota', body: 'weekly' });
    const id = await propose(w.ben, { page, base: 1, title: 'Glaze rota (new)' });
    expect(await queue(owner)).toContain(id);       // page owner
    expect(await queue(w.ana)).toContain(id);       // Atlas curator
    expect(await queue(w.ben)).not.toContain(id);   // proposer is neither
    expect(await queue(w.cleo)).not.toContain(id);  // outsider
    // proposer still sees their own proposal and its state; the outsider cannot see it at all
    expect((await as(db, w.ben, 'select state from nyx.proposals where id=$1', [id])).rows[0].state).toBe('open');
    expect((await as(db, w.cleo, 'select 1 from nyx.proposals where id=$1', [id])).rowCount).toBe(0);
  });
  it('an outsider cannot propose against a team, nor with a forged proposer or stale base', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Locked page', body: 'b' });
    await expectDbError(propose(w.cleo, { page, base: 1 }), /row-level security/);
    await expectDbError(propose(w.ben, { page, base: 7 }), /row-level security/);
    await expectDbError(as(db, w.ben, `insert into nyx.proposals (place, team_id, title, body, reason, source, source_date, proposer)
      values ('team',$1,'t','b','r','s',$2,$3)`, [w.atlas, PAST, w.ana]), /row-level security/);
  });
});

describe('merge', () => {
  it('bumps the version, writes page_versions and an audit row', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Kiln safety', body: 'old body' });
    const id = await propose(w.ben, { page, base: 1, title: 'Kiln safety v2', body: 'new body' });
    const r = await as(db, w.ana, 'select nyx.merge_proposal($1, $2) as r', [id, 'looks right']);
    expect(r.rows[0].r.version).toBe(2);
    const p = (await db.admin.query('select title, body, version, source_date::text as sd from nyx.pages where id=$1', [page])).rows[0];
    expect(p).toMatchObject({ title: 'Kiln safety v2', body: 'new body', version: 2, sd: PAST2 });
    const v = await db.admin.query('select version, editor from nyx.page_versions where page_id=$1 order by version', [page]);
    expect(v.rows).toEqual([{ version: 1, editor: null }, { version: 2, editor: w.ana }]);
    const a = await db.admin.query("select user_id, action, place, page_id, proposal_id from nyx.audit_log where proposal_id=$1", [id]);
    expect(a.rows).toEqual([{ user_id: w.ana, action: 'merge', place: 'team', page_id: page, proposal_id: id }]);
    const s = (await db.admin.query('select state, decided_by, review_note from nyx.proposals where id=$1', [id])).rows[0];
    expect(s).toEqual({ state: 'merged', decided_by: w.ana, review_note: 'looks right' });
  });
  it('lets an owner merge their own proposal and logs that', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Own page', body: 'b' });
    const id = await propose(w.ana, { page, base: 1, title: 'Own page 2' });
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [id]);
    const a = await db.admin.query("select detail from nyx.audit_log where proposal_id=$1 and action='merge'", [id]);
    expect(a.rows[0].detail.self_merge).toBe(true);
  });
  it('refuses a merge by a plain member, and a second merge', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Member page', body: 'b' });
    const id = await propose(w.ben, { page, base: 1, title: 'Member page 2' });
    await expectDbError(as(db, w.ben, 'select nyx.merge_proposal($1)', [id]), /only the page owner or a curator/);
    await expectDbError(as(db, w.cleo, 'select nyx.merge_proposal($1)', [id]), /proposal not found/);
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [id]);
    await expectDbError(as(db, w.ana, 'select nyx.merge_proposal($1)', [id]), /already merged/);
  });
  it('refuses a stale base_version with a clear message', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Stale page', body: 'b' });
    const first = await propose(w.ben, { page, base: 1, title: 'Stale A' });
    const second = await propose(w.ben, { page, base: 1, title: 'Stale B' });
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [first]);
    await expectDbError(as(db, w.ana, 'select nyx.merge_proposal($1)', [second]),
      /stale proposal: written against version 1, the page is now at version 2; propose again/);
    expect((await db.admin.query('select title from nyx.pages where id=$1', [page])).rows[0].title).toBe('Stale A');
  });
  it('merging a new-page proposal creates the page owned by the proposer', async () => {
    const id = await propose(w.ben, { page: null, title: 'Brand new topic', body: 'fresh' });
    expect(await queue(w.ana)).toContain(id);
    const r = await as(db, w.ana, 'select nyx.merge_proposal($1) as r', [id]);
    const p = (await db.admin.query('select owner_user, place, team_id, version from nyx.pages where id=$1', [r.rows[0].r.page_id])).rows[0];
    expect(p).toEqual({ owner_user: w.ben, place: 'team', team_id: w.atlas, version: 1 });
  });
  it('company: anyone proposes, only the company curator merges', async () => {
    const page = await addPage(db, { place: 'company', owner: w.ben, title: 'Fire exits', body: 'b' });
    const id = await propose(w.cleo, { page, place: 'company', team: null, base: 1, title: 'Fire exits v2' });
    expect(await queue(w.cleo)).not.toContain(id);
    expect(await queue(w.ben)).toContain(id);  // page owner
    expect(await queue(w.ana)).toContain(id);  // company curator
    await db.admin.query('update nyx.team_members set curator=false where user_id=$1 and team_id=$2', [w.ana, '00000000-0000-0000-0000-00000000c0c0']);
    expect(await queue(w.ana)).not.toContain(id);
    await expectDbError(as(db, w.ana, 'select nyx.merge_proposal($1)', [id]), /not found|only the page owner or a curator/);
    await as(db, w.ben, 'select nyx.merge_proposal($1)', [id]);
    expect((await db.admin.query('select version from nyx.pages where id=$1', [page])).rows[0].version).toBe(2);
    await db.admin.query('update nyx.team_members set curator=true where user_id=$1 and team_id=$2', [w.ana, '00000000-0000-0000-0000-00000000c0c0']);
  });
});

describe('a removed member who owns a team page', () => {
  it('cannot read proposals on it, see them in the queue, or merge/reject them', async () => {
    const hal = (await db.admin.query("insert into nyx.users (handle, display_name) values ('hal','Hal') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id) values ($1,$2)', [w.atlas, hal]);
    const page = await addPage(db, { place: 'team', owner: hal, team: w.atlas, title: 'Hal margin sheet', body: 'old' });
    await db.admin.query('delete from nyx.team_members where team_id=$1 and user_id=$2', [w.atlas, hal]);
    expect((await as(db, hal, 'select 1 from nyx.pages where id=$1', [page])).rowCount).toBe(0);
    const id = await propose(w.ana, { page, base: 1, title: 'Hal margin sheet', body: 'new confidential margin' });
    expect((await as(db, hal, 'select 1 from nyx.proposals where id=$1', [id])).rowCount).toBe(0);
    expect(await queue(hal)).not.toContain(id);
    await expectDbError(as(db, hal, 'select nyx.merge_proposal($1)', [id]), /proposal not found/);
    await expectDbError(as(db, hal, 'select nyx.reject_proposal($1)', [id]), /proposal not found/);
    expect((await db.admin.query('select version from nyx.pages where id=$1', [page])).rows[0].version).toBe(1);
    // a curator still can
    expect(await queue(w.ana)).toContain(id);
  });
});

describe('self_merge means "the merger proposed it"', () => {
  const flag = async (id: string) => (await db.admin.query("select detail from nyx.audit_log where proposal_id=$1 and action='merge'", [id])).rows[0].detail.self_merge;
  it('false when the page owner merges someone else\'s proposal', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Ben owned page', body: 'b' });
    const id = await propose(w.ana, { page, base: 1, title: 'Ben owned page 2' });
    await as(db, w.ben, 'select nyx.merge_proposal($1)', [id]);
    expect(await flag(id)).toBe(false);
  });
  it('true when a curator merges their own proposal on someone else\'s page', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Ben owned page B', body: 'b' });
    const id = await propose(w.ana, { page, base: 1, title: 'Ben owned page B2' });
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [id]);
    expect(await flag(id)).toBe(true);
  });
  it('true when the owner merges their own proposal', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Ben owned page C', body: 'b' });
    const id = await propose(w.ben, { page, base: 1, title: 'Ben owned page C2' });
    await as(db, w.ben, 'select nyx.merge_proposal($1)', [id]);
    expect(await flag(id)).toBe(true);
  });
});

describe('reject', () => {
  it('leaves the page alone, records state and audit', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Keep me', body: 'b' });
    const id = await propose(w.ben, { page, base: 1, title: 'Not this' });
    await expectDbError(as(db, w.ben, 'select nyx.reject_proposal($1)', [id]), /only the page owner or a curator/);
    await as(db, w.ana, 'select nyx.reject_proposal($1, $2)', [id, 'out of date']);
    const p = (await db.admin.query('select title, version from nyx.pages where id=$1', [page])).rows[0];
    expect(p).toEqual({ title: 'Keep me', version: 1 });
    const s = (await db.admin.query('select state, review_note from nyx.proposals where id=$1', [id])).rows[0];
    expect(s).toEqual({ state: 'rejected', review_note: 'out of date' });
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where proposal_id=$1 and action='reject'", [id])).rows[0].n).toBe(1);
    expect(await queue(w.ana)).not.toContain(id);
  });
});
