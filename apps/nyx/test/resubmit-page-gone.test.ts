import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST2, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';

// A suggestion can outlive its page. Sending it again, answering for it or approving it needs the page to be current, as creating one does,
// and the refusal says that the page is the reason. Suggestions are written by the admin here: the propose tools may refuse such a page themselves.
let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client; let n = 0;
beforeAll(async () => {
  db = await createTestDb({ fakeNow: false }); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
});
afterAll(async () => { await api.close(); await db.drop(); });

const teamPage = () => addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: `Kiln rules ${++n}`, body: 'old words' });
const briefPage = async () => (await db.admin.query(
  "insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine', $1, 'Morning brief', 'brief', 'arrived') returning id", [w.ben])).rows[0].id as string;
const set = (page: string, sql: string) => db.admin.query(`update nyx.pages set ${sql} where id = $1`, [page]);
const ARCHIVE = "status = 'archived'";
const DELETE = "status = 'archived', deleted_at = now()";
/** Ben's suggestion, written against the version the page has now. */
const suggestion = async (page: string, state: string) => (await db.admin.query(
  `insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer, reviewer_id, state)
   select id, 'team', $2, version, 'new words', 'fix', 'notes', $3, $4, $5, $6 from nyx.pages where id = $1 returning id`,
  [page, w.atlas, PAST2, w.ben, w.ana, state])).rows[0].id as string;
const stateOf = async (page: string) => (await db.admin.query('select state, revision from nyx.proposals where page_id = $1 order by created_at, id', [page])).rows;
const bodyOf = async (page: string) => (await db.admin.query('select body from nyx.pages where id = $1', [page])).rows[0].body as string;
const resubmit = (id: string) => ben.post(`/api/proposals/${id}/resubmit`, {});
const GONE = 'The page this suggestion is for is no longer available, so nothing was changed.';
const AGAIN = { error: { code: 'not_found', message: `${GONE} You can suggest the change on a page you can open.` } };

describe('resubmit: the page is not current any more', () => {
  const gone: [string, () => Promise<string>][] = [
    ['archived', async () => { const p = await teamPage(); await set(p, ARCHIVE); return p; }],
    ['deleted', async () => { const p = await teamPage(); await set(p, DELETE); return p; }],
    ['a brief', briefPage],
  ];
  for (const [what, make] of gone) {
    for (const state of ['withdrawn', 'expired', 'changes_requested']) {
      it(`${what}, ${state}, written against the version the page has: refused with the reason, nothing saved`, async () => {
        const page = await make(); const id = await suggestion(page, state);
        const r = await resubmit(id);
        expect(r.status, r.text).toBe(404); expect(r.json).toEqual(AGAIN);
        expect(await stateOf(page)).toEqual([{ state, revision: 1 }]);
      });
    }
  }
});

describe('answer and approve: the page is not current any more', () => {
  it('approve: refused with the reason over REST, the page is untouched, and it can still be rejected', async () => {
    const page = await teamPage(); const id = await suggestion(page, 'open'); await set(page, ARCHIVE);
    const r = await ana.post(`/api/proposals/${id}/decide`, { decision: 'approve', revision: 1 });
    expect(r.status, r.text).toBe(404);
    expect(r.json).toEqual({ error: { code: 'not_found', message: `${GONE} You can reject this suggestion.` } });
    expect(await bodyOf(page)).toBe('old words');
    expect(await stateOf(page)).toEqual([{ state: 'open', revision: 1 }]);
    expect((await ana.post(`/api/proposals/${id}/decide`, { decision: 'reject', note: 'page is gone', revision: 1 })).status).toBe(200);
  });
});
