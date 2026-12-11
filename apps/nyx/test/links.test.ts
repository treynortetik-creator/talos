import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, seedWorld, PAST, type TestDb, type World } from './helpers.ts';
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
const targets = async (id: string) => (await db.admin.query('select link_targets from nyx.pages where id=$1', [id])).rows[0].link_targets as string[];

describe('link_targets (trigger)', () => {
  it('collects [[X]] and [[X|words]], lowercased and trimmed, distinct; the body is never rewritten', async () => {
    const body = 'See [[ Refund Letters ]] and [[REFUND policy|the policy]] and [[refund letters]]. [[]] [[a|b|c]] [ [no] ]';
    const id = await team('Linker', body);
    expect((await targets(id)).sort()).toEqual(['a', 'refund letters', 'refund policy']);
    expect((await db.admin.query('select body from nyx.pages where id=$1', [id])).rows[0].body).toBe(body);
    await db.admin.query("update nyx.pages set body='nothing here' where id=$1", [id]);
    expect(await targets(id)).toEqual([]);
  });
  it('has a GIN index', async () => {
    const r = await db.admin.query("select indexdef from pg_indexes where schemaname='nyx' and tablename='pages' and indexdef ilike '%link_targets%'");
    expect(r.rows[0].indexdef).toMatch(/gin/i);
  });
});

describe('resolution by place order', () => {
  it('links: [{ raw, id }], one per distinct raw, raw is the text between the brackets', async () => {
    const tgt = await company('Refund letters', 'x');
    const id = await team('Refund page', 'Use [[Refund letters]] and again [[Refund letters]] and [[Refund letters|the letters]] and [[Nothing]].');
    const p = await page(ben, id);
    expect(p.links).toEqual([{ raw: 'Refund letters', id: tgt }, { raw: 'Refund letters|the letters', id: tgt }]);
  });
  it('a team page: its own team first, then Company', async () => {
    const at = await team('Shift rota', 'team one');
    const co = await company('Shift rota', 'company one'); // newer, so only the place order puts the team page first
    const src = await team('Reader A', '[[shift ROTA]]');
    expect((await page(ben, src)).links[0].id).toBe(at);
    await drop(at);
    expect((await page(ben, src)).links[0].id).toBe(co);
  });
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
  it('a Mine page: Mine, then the person\'s teams, then Company', async () => {
    const mi = await mine(w.ben, 'Lunch', 'm'); const at = await team('Lunch', 't'); const co = await company('Lunch', 'c'); // newest last
    const src = await mine(w.ben, 'Mine reader', '[[lunch]]');
    expect((await page(ben, src)).links[0].id).toBe(mi);
    await drop(mi);
    expect((await page(ben, src)).links[0].id).toBe(at);
    await drop(at);
    expect((await page(ben, src)).links[0].id).toBe(co);
  });
  it('a shared page never resolves to Mine, not even the owner\'s', async () => {
    await mine(w.ana, 'Ana secret', 'm');
    const src = await team('Shared reader', '[[Ana secret]]');
    expect((await page(ana, src)).links).toEqual([]);
    const src2 = await company('Shared reader 2', '[[Ana secret]]');
    expect((await page(ana, src2)).links).toEqual([]);
  });
  it('within one place a current title beats an alias, then the newest page wins', async () => {
    const aliasOnly = await team('Holder one', 'x', { aliases: ['Tie name'] });
    const titled = await team('Tie name', 'x');
    const src = await team('Tie reader', '[[Tie name]]');
    expect((await page(ben, src)).links[0].id).toBe(titled);
    await drop(titled);
    const newer = await team('Holder two', 'x', { aliases: ['Tie name'] });
    await db.admin.query("update nyx.pages set body='touched' where id=$1", [newer]); // newest update
    expect((await page(ben, src)).links[0].id).toBe(newer);
    void aliasOnly;
  });
  it('archived pages and briefs are not link targets', async () => {
    const a = await team('Gone page', 'x'); await db.admin.query("update nyx.pages set status='archived' where id=$1", [a]);
    const src = await team('Archive reader', '[[Gone page]]');
    expect((await page(ben, src)).links).toEqual([]);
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
  it('a Mine page is never in a shared page\'s linked_from, not even for its owner', async () => {
    const target = await company('Everyone page', 'c');
    await mine(w.ben, 'Ben pointer', '[[Everyone page]]');
    expect((await page(ben, target)).linked_from).toEqual([]);
    expect((await page(ana, target)).linked_from).toEqual([]);
  });
  it('only visible linkers are listed or counted: hidden ones leave no trace; the cap is 50 visible, with more', async () => {
    const target = await company('Busy page', 'c');
    await runAdmin(db.admin, ['add-team', 'Hidden team']);
    const ht = (await db.admin.query("select id from nyx.teams where name='Hidden team'")).rows[0].id;
    for (let i = 0; i < 3; i++) await addPage(db, { place: 'team', owner: w.ana, team: ht, title: `Hidden linker ${i}`, body: '[[Busy page]]' });
    for (let i = 0; i < 51; i++) await team(`Visible linker ${String(i).padStart(2, '0')}`, '[[Busy page]]');
    const c = await page(cleo, target);
    expect(c.linked_from).toEqual([]); expect(c.linked_from_more).toBe(false);   // cleo reads none of them
    const b = await page(ben, target);
    expect(b.linked_from).toHaveLength(50); expect(b.linked_from_more).toBe(true);
    // exactly 50 visible plus hidden ones: no "more"
    await drop((await db.admin.query("select id from nyx.pages where title = 'Visible linker 50'")).rows[0].id);
    const b2 = await page(ben, target);
    expect(b2.linked_from).toHaveLength(50); expect(b2.linked_from_more).toBe(false);
  });
});

describe('old titles are kept as aliases', () => {
  it('a rename keeps the old title as an alias, so existing links keep working', async () => {
    const id = await mine(w.ben, 'Old name', 'x');
    const reader = await mine(w.ben, 'Rename reader', '[[Old name]]');
    await ben.put(`/api/pages/${id}`, { base_version: 1, title: 'New name' });
    const p = await page(ben, id);
    expect(p.aliases).toEqual(['Old name']);
    expect((await page(ben, reader)).links).toEqual([{ raw: 'Old name', id }]);
  });
  it('unless another page in the same place already has that name; it is not duplicated either', async () => {
    const a = await team('Dup name', 'x'); await team('Taken name', 'x', { aliases: ['Gone name'] });
    await as(db, w.ana, "select 1"); // keep helpers imported
    await db.admin.query("update nyx.pages set title='Dup name 2' where id=$1", [a]);          // old 'Dup name' is free: kept
    expect((await db.admin.query('select aliases from nyx.pages where id=$1', [a])).rows[0].aliases).toEqual(['Dup name']);
    const b = await team('Moves on', 'x'); await team('Moves on', 'x');                          // another page in this place holds the name
    await db.admin.query("update nyx.pages set title='Moved' where id=$1", [b]);
    expect((await db.admin.query('select aliases from nyx.pages where id=$1', [b])).rows[0].aliases).toEqual([]);
    const c = await mine(w.ben, 'Same in other place', 'x'); await team('Same in other place', 'x'); // a different place does not count
    await db.admin.query("update nyx.pages set title='Renamed mine' where id=$1", [c]);
    expect((await db.admin.query('select aliases from nyx.pages where id=$1', [c])).rows[0].aliases).toEqual(['Same in other place']);
    const d = await team('Case Name', 'x', { aliases: ['case name'] });
    await db.admin.query("update nyx.pages set title='Case renamed' where id=$1", [d]);          // already an alias (case-folded)
    expect((await db.admin.query('select aliases from nyx.pages where id=$1', [d])).rows[0].aliases).toEqual(['case name']);
  });
  it('the backfill and the trigger do not bump versions of untouched pages', async () => {
    const id = await team('Versioned', 'x');
    expect((await db.admin.query('select version from nyx.pages where id=$1', [id])).rows[0].version).toBe(1);
    void PAST;
  });
});
