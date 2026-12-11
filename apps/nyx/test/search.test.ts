import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, PAST2, type TestDb, type World } from './helpers.ts';
import { markConflicts, searchPages, type Hit } from '../src/search.ts';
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
  it('finds a page by alias, and alias outranks a body mention', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Kiln firing curves', aliases: ['bisque schedule'], body: 'cone 04' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Misc notes', body: 'the bisque comes out slowly' });
    const r = await search(w.ben, 'bisque schedule');
    expect(r[0].title).toBe('Kiln firing curves');
  });
  it('breaks ties by recency (checked date)', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Slip casting', body: 'same words', checked_date: PAST });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Slip casting', body: 'same words', checked_date: PAST2 });
    const r = await search(w.ben, 'slip casting');
    expect(r.map((x) => x.checked_date)).toEqual([PAST2, PAST]);
  });
  it('returns the expired flag from review_by, computed at read time', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Old tile spec', review_by: PAST });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Fresh tile spec', review_by: '2999-01-01' });
    const r = await search(w.ben, 'tile spec');
    expect(Object.fromEntries(r.map((x) => [x.title, x.expired]))).toEqual({ 'Old tile spec': true, 'Fresh tile spec': false });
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

describe('conflicts: a page that clashes with two different pages', () => {
  it('Kiln vent / Flue: company pages never rank below the mine page, and all three are flagged', async () => {
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Kiln vent', aliases: ['Flue'], body: 'kiln vent flue notes', checked_date: PAST2 });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Kiln vent', body: 'x', checked_date: PAST });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Flue', body: 'x', checked_date: PAST });
    const r = await search(w.ben, 'kiln vent or flue');
    expect(r.length).toBe(3);
    expect(r.every((x) => x.disagree)).toBe(true);
    const mineAt = r.findIndex((x) => x.place === 'mine');
    expect(mineAt).toBe(2);
  });
  it('markConflicts on a hand-made list (the order that broke it)', () => {
    const h = (title: string, place: any, aliases: string[] = []): Hit => ({ id: title + place, title, one_line: '', place, owner: null, checked_date: null, source_date: null, expired: false, disagree: false, aliases, page_type: 'page' });
    const hits = [h('Kiln vent', 'mine', ['Flue']), h('Kiln vent', 'company'), h('Flue', 'company'), h('Unrelated', 'mine')];
    markConflicts(hits);
    expect(hits.map((x) => [x.title, x.place, x.disagree])).toEqual([
      ['Kiln vent', 'company', true], ['Flue', 'company', true], ['Kiln vent', 'mine', true], ['Unrelated', 'mine', false]]);
  });
});

describe('conflicts', () => {
  it('returns both a mine and a company page with the same title, company first, flagged as disagreeing', async () => {
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Glaze mixing ratio', body: 'two to one', checked_date: PAST2 });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Glaze mixing ratio', body: 'three to one', checked_date: PAST });
    const r = await search(w.ben, 'glaze mixing ratio');
    expect(r.map((x) => x.place)).toEqual(['company', 'mine']); // mine is newer yet never outranks company
    expect(r.every((x) => x.disagree)).toBe(true);
    expect(r.map((x) => x.checked_date)).toEqual([PAST, PAST2]);
  });
  it('flags an alias clash across places', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Wedging', aliases: ['clay prep'], body: 'x' });
    await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Clay preparation', aliases: ['Clay Prep'], body: 'x' });
    const r = await search(w.ben, 'clay prep');
    expect(r.length).toBe(2);
    expect(r.every((x) => x.disagree)).toBe(true);
  });
  it('does not flag two pages that merely share words', async () => {
    await addPage(db, { place: 'company', owner: w.ana, title: 'Spray booth rules', body: 'x' });
    await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Spray booth rota', body: 'x' });
    const r = await search(w.ben, 'spray booth');
    expect(r.every((x) => !x.disagree)).toBe(true);
  });
  it('never leaks someone else\'s mine page into a conflict', async () => {
    await addPage(db, { place: 'mine', owner: w.ben, title: 'Secret recipe', body: 'x' });
    await addPage(db, { place: 'company', owner: w.ana, title: 'Secret recipe', body: 'y' });
    const r = await search(w.cleo, 'secret recipe');
    expect(r.map((x) => x.place)).toEqual(['company']);
    expect(r[0].disagree).toBe(false);
  });
});
