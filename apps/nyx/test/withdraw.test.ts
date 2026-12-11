import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, expectDbError, seedWorld, PAST, type TestDb, type World } from './helpers.ts';

let db: TestDb; let w: World; let page: string;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Withdraw subject', body: 'b' });
});
afterAll(async () => { await db.drop(); });

const propose = async (who: string) => (await as(db, who,
  `insert into nyx.proposals (page_id, place, team_id, base_version, title, reason, source, source_date, proposer)
   values ($1,'team',$2,1,'Withdraw subject 2','r','s',$3,$4) returning id`, [page, w.atlas, PAST, who])).rows[0].id as string;

describe('withdraw_proposal (SQL, as nyx_app)', () => {
  it('lets the proposer withdraw an open proposal and writes an audit row', async () => {
    const id = await propose(w.ben);
    await as(db, w.ben, 'select nyx.withdraw_proposal($1)', [id]);
    const p = (await db.admin.query('select state, decided_by, decided_at is not null as decided from nyx.proposals where id=$1', [id])).rows[0];
    expect(p).toEqual({ state: 'withdrawn', decided_by: null, decided: true });
    const a = await db.admin.query("select user_id, action, place, page_id from nyx.audit_log where proposal_id=$1", [id]);
    expect(a.rows).toEqual([{ user_id: w.ben, action: 'withdraw', place: 'team', page_id: page }]);
    // it leaves every queue
    expect((await as(db, w.ana, "select 1 from nyx.proposals where id=$1 and state='open'", [id])).rowCount).toBe(0);
  });
  it('refuses anyone but the proposer, including the owner and a curator', async () => {
    const id = await propose(w.ben);
    await expectDbError(as(db, w.ana, 'select nyx.withdraw_proposal($1)', [id]), /only the proposer can withdraw/);
    await expectDbError(as(db, w.cleo, 'select nyx.withdraw_proposal($1)', [id]), /proposal not found/);
    expect((await db.admin.query('select state from nyx.proposals where id=$1', [id])).rows[0].state).toBe('open');
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where proposal_id=$1 and action='withdraw'", [id])).rows[0].n).toBe(0);
  });
  it('refuses once the proposal is no longer open (merged, rejected, withdrawn)', async () => {
    const merged = await propose(w.ben);
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [merged]);
    await expectDbError(as(db, w.ben, 'select nyx.withdraw_proposal($1)', [merged]), /already merged/);
    page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Withdraw subject B', body: 'b' });
    const rejected = await propose(w.ben);
    await as(db, w.ana, 'select nyx.reject_proposal($1, \'because\')', [rejected]);
    await expectDbError(as(db, w.ben, 'select nyx.withdraw_proposal($1)', [rejected]), /already rejected/);
    const wd = await propose(w.ben);
    await as(db, w.ben, 'select nyx.withdraw_proposal($1)', [wd]);
    await expectDbError(as(db, w.ben, 'select nyx.withdraw_proposal($1)', [wd]), /already withdrawn/);
  });
  it('a withdrawn proposal can no longer be merged', async () => {
    const id = await propose(w.ben);
    await as(db, w.ben, 'select nyx.withdraw_proposal($1)', [id]);
    await expectDbError(as(db, w.ana, 'select nyx.merge_proposal($1)', [id]), /already withdrawn/);
  });
  it('a disabled user cannot withdraw', async () => {
    const id = await propose(w.ben);
    await expectDbError(as(db, w.dev, 'select nyx.withdraw_proposal($1)', [id]), /not allowed/);
  });
});
