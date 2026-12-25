import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts'
import { searchPages } from '../src/search.ts';
import { withUser } from '../src/db.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });
const search = (who: string, q: string, place?: string) => withUser(db.app, who, (c) => searchPages(c, q, place));

describe('search ranking', () => {
  it('title hit outranks a body-only hit', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Pottery wheel guide', body: 'steps' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Studio handbook', body: 'mentions pottery once in a long body' });
    const r = await search(w.ben, 'pottery');
    expect(r.map((x) => x.title)).toEqual(['Pottery wheel guide', 'Studio handbook']);
  });
  it('excludes archived pages and honours the place filter', async () => {
    const id = await addPage(db, { place: 'mine', owner: w.ben, title: 'Retired jig plan' });
    await db.admin.query("update nyx.pages set status='archived' where id=$1", [id]);
    expect(await search(w.ben, 'jig plan')).toEqual([]);
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Lathe jig' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Lathe jig standard' });
    expect((await search(w.ben, 'lathe jig', 'company')).map((x) => x.place)).toEqual(['company']);
  });
});

describe('conflicts', () => {
  it('never leaks someone else\'s mine page into a conflict', async () => {
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Secret recipe', body: 'x' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Secret recipe', body: 'y' });
    const r = await search(w.cleo, 'secret recipe');
    expect(r.map((x) => x.place)).toEqual(['company']);
    expect(r[0].disagree).toBe(false);
  });
});
