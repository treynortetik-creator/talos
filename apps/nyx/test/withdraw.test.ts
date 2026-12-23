import { afterAll, beforeAll, describe, it } from 'vitest';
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
