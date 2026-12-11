import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, expectDbError, seedWorld, PAST, type TestDb, type World } from './helpers.ts';
import { runAdmin } from '../src/admin.ts';

// main before this let a removed member read their own old proposals in that place.
let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });
const admin = (...a: string[]) => runAdmin(db.admin, a);
const propose = async (who: string, page: string | null, team: string | null, place = 'team') =>
  (await as(db, who, `insert into nyx.proposals (page_id, place, team_id, base_version, title, body, reason, source, source_date, proposer)
    values ($1,$2,$3,$4,'T','B','r','s',$5,$6) returning id`,
  [page, place, team, page ? 1 : null, PAST, who])).rows[0].id as string;
const sees = async (who: string, id: string) => (await as(db, who, 'select 1 from nyx.proposals where id=$1', [id])).rowCount === 1;

describe('proposals_read: the proposer branch needs current access to the place', () => {
  it('a removed member no longer reads, withdraws, merges or rejects their own team proposal', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'P1', body: 'x' });
    const pr = await propose(w.ben, page, w.atlas);
    expect(await sees(w.ben, pr)).toBe(true);
    await admin('remove-member', 'Atlas', 'ben');
    expect(await sees(w.ben, pr)).toBe(false);
    await expectDbError(as(db, w.ben, 'select nyx.withdraw_proposal($1)', [pr]), /proposal not found/);
    await expectDbError(as(db, w.ben, 'select nyx.reject_proposal($1)', [pr]), /proposal not found/);
    await expectDbError(as(db, w.ben, 'select nyx.merge_proposal($1)', [pr]), /proposal not found/);
    expect((await db.admin.query('select state from nyx.proposals where id=$1', [pr])).rows[0].state).toBe('open');
    expect(await sees(w.ana, pr)).toBe(true); // the curator still does
    await admin('add-member', 'Atlas', 'ben');
    expect(await sees(w.ben, pr)).toBe(true);   // back in: the proposal is visible again
  });
  it('a new-page team proposal behaves the same', async () => {
    const pr = await propose(w.ben, null, w.atlas);
    await admin('remove-member', 'Atlas', 'ben');
    expect(await sees(w.ben, pr)).toBe(false);
    await admin('add-member', 'Atlas', 'ben');
  });
  it('company proposals are unchanged: any signed-in proposer keeps reading them', async () => {
    const pr = await propose(w.cleo, null, null, 'company');
    expect(await sees(w.cleo, pr)).toBe(true);
  });
  it('a disabled proposer reads nothing', async () => {
    const pr = await propose(w.ben, null, w.atlas);
    await admin('disable-user', 'ben');
    expect(await sees(w.ben, pr)).toBe(false);
    await admin('disable-user', 'ben', '--enable');
  });
});

// Audit of the same shape (a read admitted by authorship or ownership with no current access to the place).
describe('audit sweep: no other read policy admits a row by authorship without current access', () => {
  it('pages: team pages need membership even for the owner who was removed', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Owned by ben', body: 'x' });
    await admin('remove-member', 'Atlas', 'ben');
    expect((await as(db, w.ben, 'select 1 from nyx.pages where id=$1', [page])).rowCount).toBe(0);
    await admin('add-member', 'Atlas', 'ben');
  });
  it('page_versions: a removed owner or editor reads no old version', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Versions of ben', body: 'x' });
    await db.admin.query("update nyx.pages set body='y' where id=$1", [page]);
    await admin('remove-member', 'Atlas', 'ben');
    expect((await as(db, w.ben, 'select 1 from nyx.page_versions where page_id=$1', [page])).rowCount).toBe(0);
    await admin('add-member', 'Atlas', 'ben');
  });
  it('proposal owner branch: a removed page owner does not read proposals on their page, and cannot decide them', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Ben page', body: 'x' });
    const pr = await propose(w.ana, page, w.atlas);
    await admin('remove-member', 'Atlas', 'ben');
    expect(await sees(w.ben, pr)).toBe(false);
    await expectDbError(as(db, w.ben, 'select nyx.merge_proposal($1)', [pr]), /not found/);
    await admin('add-member', 'Atlas', 'ben');
  });
  it('audit_log has no read path for the app role; runs hold only the caller\'s own Mine data', async () => {
    await expect(as(db, w.ana, 'select * from nyx.audit_log')).rejects.toThrow(/permission denied/);
    await db.admin.query("insert into nyx.runs (user_id, run_id) values ($1,'r-ben')", [w.ben]);
    expect((await as(db, w.cleo, 'select 1 from nyx.runs')).rowCount).toBe(0);
    expect((await as(db, w.ben, 'select 1 from nyx.runs')).rowCount).toBe(1);
  });
  it('team_members and teams: a removed member sees neither the team nor its roster', async () => {
    await admin('remove-member', 'Atlas', 'ben');
    expect((await as(db, w.ben, 'select 1 from nyx.teams where id=$1', [w.atlas])).rowCount).toBe(0);
    expect((await as(db, w.ben, 'select 1 from nyx.team_members where team_id=$1', [w.atlas])).rowCount).toBe(0);
    await admin('add-member', 'Atlas', 'ben');
  });
});
