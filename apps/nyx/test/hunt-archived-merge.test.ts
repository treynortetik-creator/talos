import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST2, type TestDb, type World } from './helpers.ts';
import { runTool, nyxPropose, nyxReview } from '../src/tools.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });

describe('a suggestion on a team page that was taken down (archived)', () => {
  it('is refused, and approving it never writes into the archived page', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Kiln rules', body: 'old words' });
    await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [page]);
    const p = await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, {
      place: 'team', page_id: page, changes: { body: 'new words' }, reason: 'fix', source: 'notes', source_date: PAST2,
    }));
    const id = p.text.match(/Proposal ([0-9a-f-]{36})/)?.[1];
    const m = id ? await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: id, decision: 'merge' })) : null;
    const after = (await db.admin.query('select status, body from nyx.pages where id = $1', [page])).rows[0];
    const merged = (await db.admin.query("select count(*)::int as n from nyx.proposals where page_id = $1 and state = 'merged'", [page])).rows[0].n;
    expect({ proposeRefused: p.isError === true, mergeText: m?.text ?? null, body: after.body, merged }).toEqual({
      proposeRefused: true, mergeText: null, body: 'old words', merged: 0,
    });
  });

  it('a suggestion already open when the page is archived cannot be merged either', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Glaze rules', body: 'old words' });
    const p = await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, {
      place: 'team', page_id: page, changes: { body: 'new words' }, reason: 'fix', source: 'notes', source_date: PAST2,
    }));
    const id = p.text.match(/Proposal ([0-9a-f-]{36})/)?.[1];
    expect(id).toBeTruthy();
    await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [page]);
    const m = await runTool(db.app, w.ana, (c) => nyxReview(c, w.ana, { proposal_id: id!, decision: 'merge' }));
    const after = (await db.admin.query('select body from nyx.pages where id = $1', [page])).rows[0];
    expect({ isError: m.isError === true, body: after.body }).toEqual({ isError: true, body: 'old words' });
  });
  it('the database itself refuses to mark a suggestion on an archived page merged', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Wedge rules', body: 'old words' });
    const p = await runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, {
      place: 'team', page_id: page, changes: { body: 'new words' }, reason: 'fix', source: 'notes', source_date: PAST2,
    }));
    const id = p.text.match(/Proposal ([0-9a-f-]{36})/)?.[1];
    await db.admin.query("update nyx.pages set status = 'archived' where id = $1", [page]);
    await expect(db.admin.query("update nyx.proposals set state = 'merged' where id = $1", [id])).rejects.toThrow(/no longer current/);
  });

  const propose = (page: string, place: 'team' | 'mine' = 'team') => runTool(db.app, w.ben, (c) => nyxPropose(c, w.ben, {
    place, page_id: page, changes: { body: 'new words' }, reason: 'fix', source: 'notes', source_date: PAST2,
  }));
  const proposalsOn = async (page: string) => (await db.admin.query('select count(*)::int as n from nyx.proposals where page_id = $1', [page])).rows[0].n;

  it('a page that was deleted is refused with nothing saved', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Gone rules', body: 'old words' });
    await db.admin.query("update nyx.pages set status = 'archived', deleted_at = now() where id = $1", [page]);
    const p = await propose(page);
    expect({ isError: p.isError === true, saved: await proposalsOn(page) }).toEqual({ isError: true, saved: 0 });
    const never = await propose('00000000-0000-4000-8000-000000000000');
    expect(never.isError).toBe(true);
  });

  it('a brief is refused with nothing saved, and the current page beside it still works', async () => {
    const brief = (await db.admin.query(
      "insert into nyx.pages (place, owner_user, title, page_type, brief_state) values ('mine', $1, 'Morning brief', 'brief', 'arrived') returning id", [w.ben])).rows[0].id as string;
    const p = await propose(brief);
    expect({ isError: p.isError === true, saved: await proposalsOn(brief) }).toEqual({ isError: true, saved: 0 });
    const page = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Live rules', body: 'old words' });
    const ok = await propose(page);
    expect({ isError: ok.isError === true, saved: await proposalsOn(page) }).toEqual({ isError: false, saved: 1 });
  });
});
