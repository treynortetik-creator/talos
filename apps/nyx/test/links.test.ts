import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { startApi, Client, type Api } from './api-helpers.ts';
import { runAdmin } from '../src/admin.ts';

let db: TestDb; let w: World; let api: Api; let ana: Client; let ben: Client; let cleo: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); api = await startApi(db);
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben'); cleo = await new Client(api).signIn('cleo');
});
afterAll(async () => { await api.close(); await db.drop(); });
const team = (title: string, body: string, o: object = {}) => addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title, body, ...o });
const company = (title: string, body: string, o: object = {}) => addPage(db, { place: 'company', owner: w.ana, title, body, ...o });
const mine = (owner: string, title: string, body: string, o: object = {}) => addPage(db, { place: 'mine', owner, title, body, ...o });
const page = async (c: Client, id: string) => (await c.get(`/api/pages/${id}`)).json;
const drop = async (id: string) => { await db.admin.query('delete from nyx.page_versions where page_id=$1', [id]); await db.admin.query('delete from nyx.pages where id=$1', [id]); };

describe('resolution by place order', () => {
  it('a Company page links to Company only, even when a team page has the name', async () => {
    const co = await company('Opening hours', 'c');
    await team('Opening hours', 't');
    const src = await company('Company reader', '[[Opening hours]]');
    expect((await page(ana, src)).links[0].id).toBe(co);
    const only = await team('Only in team', 't');
    const src2 = await company('Company reader 2', '[[Only in team]]');
    expect((await page(ana, src2)).links).toEqual([]);
    void only;
  });
  it('a shared page never resolves to Mine, not even the owner\'s', async () => {
    await mine(w.ana, 'Ana secret', 'm');
    const src = await team('Shared reader', '[[Ana secret]]');
    expect((await page(ana, src)).links).toEqual([]);
    const src2 = await company('Shared reader 2', '[[Ana secret]]');
    expect((await page(ana, src2)).links).toEqual([]);
  });
});

describe('only pages the caller may open (404 parity: absence is the same)', () => {
  it('a link to a page in a team the reader is not in is absent, identical to a link to nothing', async () => {
    await runAdmin(db.admin, ['add-team', 'Borealis']);
    const bor = (await db.admin.query("select id from nyx.teams where name='Borealis'")).rows[0].id;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [bor, w.ben]);
    await addPage(db, { place: 'team', owner: w.ben, team: bor, title: 'Hidden thing', body: 'x' });
    // a Mine page of ben's links to it; ana cannot see ben's Mine page, so build the comparison on a Mine page of ana's
    const a = await mine(w.ana, 'Ana links', '[[Hidden thing]] [[No such page]]');
    const p = await page(ana, a);
    expect(p.links).toEqual([]);
    const b = await mine(w.ben, 'Ben links', '[[Hidden thing]] [[No such page]]');
    expect((await page(ben, b)).links.map((l: any) => l.raw)).toEqual(['Hidden thing']);
    // same JSON shape for a link that resolves nowhere and one that resolves to something the reader may not open
    const x = await mine(w.ana, 'Ana x', '[[Hidden thing]]'); const y = await mine(w.ana, 'Ana y', '[[No such page]]');
    expect(JSON.stringify((await page(ana, x)).links)).toBe(JSON.stringify((await page(ana, y)).links));
  });
  it('a shadowing page the reader cannot see does not hide a visible one further away', async () => {
    const co = await company('Shadow name', 'c');
    const src = await mine(w.cleo, 'Cleo shadow reader', '[[Shadow name]]');
    await mine(w.ben, 'Shadow name', "ben's own, invisible to cleo");
    expect((await page(cleo, src)).links[0].id).toBe(co);
  });
});

describe('linked_from', () => {
  it('the reverse rule: only linkers whose link resolves here; a Mine page never appears in a shared page\'s linked_from', async () => {
    const target = await company('Return policy', 'c');
    const tl = await team('Atlas linker', 'see [[Return policy]]');
    await company('Company linker', 'see [[return policy|policy]]');
    await mine(w.ben, 'Ben mine linker', '[[Return policy]]');
    const shadow = await team('Return policy', 'team version');          // Atlas links now resolve to this one
    const p = await page(ben, target);
    expect(p.linked_from.map((l: any) => l.title)).toEqual(['Company linker']);
    const q = await page(ben, shadow);
    expect(q.linked_from.map((l: any) => l.title).sort()).toEqual(['Atlas linker']);
    expect(p.linked_from[0]).toEqual({ id: expect.any(String), title: 'Company linker', place: { kind: 'company', id: expect.any(String), name: 'Company' } });
    await drop(shadow);
    expect((await page(ben, target)).linked_from.map((l: any) => l.title).sort()).toEqual(['Atlas linker', 'Company linker']);
    void tl;
  });
});
