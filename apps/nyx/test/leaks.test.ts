import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, createTestDb, seedWorld, PAST, type TestDb, type World } from './helpers.ts';
import { withUser } from '../src/db.ts';

// Red-capable leak tests: each fails if the person/team check is cached across statements, a transaction,
// or a pooled connection. Several run on a pool of ONE connection so the same backend serves everyone.

let db: TestDb; let w: World; let one: pg.Pool;
let page: string; // Atlas page owned by ben
let prop: string; // open proposal on it by ana (ben sees it only through the owner branch)
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  one = new pg.Pool({ connectionString: db.appUrl, max: 1 });
  page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Atlas plan', body: 'b' });
  await db.admin.query(`insert into nyx.page_versions (page_id, version, snapshot, place, owner_user, team_id, editor) values ($1, 99, '{}', 'team', $2, $3, $2)`, [page, w.ben, w.atlas]);
  prop = (await db.admin.query(
    `insert into nyx.proposals (page_id, place, team_id, base_version, title, reason, source, source_date, proposer)
     values ($1,'team',$2,(select version from nyx.pages where id=$1),'t','r','s',$3,$4) returning id`, [page, w.atlas, PAST, w.ana])).rows[0].id as string;
});
afterAll(async () => { await one.end(); await db.drop(); });

const count = async (c: pg.PoolClient, table: string) => (await c.query(`select count(*)::int n from nyx.${table}`)).rows[0].n as number;
const seen = async (c: pg.PoolClient) => ({ pages: await count(c, 'pages'), proposals: await count(c, 'proposals'), versions: await count(c, 'page_versions') });
const ZERO = { pages: 0, proposals: 0, versions: 0 };
const pid = async (c: pg.PoolClient) => (await c.query('select pg_backend_pid() p')).rows[0].p as number;
const removeBen = () => db.admin.query('delete from nyx.team_members where team_id=$1 and user_id=$2', [w.atlas, w.ben]);
const restoreBen = () => db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,false) on conflict do nothing', [w.atlas, w.ben]);
const enableDev = () => db.admin.query('update nyx.users set disabled=false where id=$1', [w.ben]);

describe('a change made on a second connection shows up inside an open transaction', () => {
  it('member removed: the next statement of the same transaction sees 0 of that team', async () => {
    try {
      await withUser(db.app, w.ben, async (c) => {
        const before = await seen(c);
        expect(before.pages).toBeGreaterThan(0); expect(before.proposals).toBe(1); expect(before.versions).toBeGreaterThan(0);
        await removeBen(); // second connection, committed
        expect(await seen(c)).toEqual(ZERO);
      });
    } finally { await restoreBen(); }
  });
  it('person disabled: the next statement of the same transaction sees 0 rows', async () => {
    try {
      await withUser(db.app, w.ben, async (c) => {
        expect((await seen(c)).pages).toBeGreaterThan(0);
        await db.admin.query('update nyx.users set disabled=true where id=$1', [w.ben]);
        expect(await seen(c)).toEqual(ZERO);
      });
    } finally { await enableDev(); }
  });
  it('forced generic plan: a prepared statement run 6+ times before the removal returns 0 after it', async () => {
    const q = (name: string, table: string) => ({ name, text: `select count(*)::int n from nyx.${table}` });
    try {
      await withUser(one, w.ben, async (c) => {
        await c.query('set local plan_cache_mode = force_generic_plan');
        for (const t of ['pages', 'proposals', 'page_versions']) {
          for (let i = 0; i < 7; i++) expect((await c.query(q(`gp_${t}`, t))).rows[0].n).toBeGreaterThan(0);
        }
        await removeBen();
        for (const t of ['pages', 'proposals', 'page_versions']) expect((await c.query(q(`gp_${t}`, t))).rows[0].n).toBe(0);
      });
    } finally { await restoreBen(); }
  });
});

describe('a pooled connection reused by another person (pool of one: the same backend serves all)', () => {
  it('A, then B, then nobody: each sees only their own rows on the same connection', async () => {
    const a = await withUser(one, w.ben, async (c) => ({ p: await pid(c), s: await seen(c) }));
    const b = await withUser(one, w.cleo, async (c) => ({ p: await pid(c), s: await seen(c) }));
    const n = await withUser(one, null, async (c) => ({ p: await pid(c), s: await seen(c), guc: (await c.query("select current_setting('nyx.user_id', true) g")).rows[0].g }));
    expect(a.s.pages).toBeGreaterThan(0);
    expect(b.p).toBe(a.p); expect(n.p).toBe(a.p);
    expect(b.s).toEqual(ZERO); // cleo is in no team and owns nothing
    expect(n.s).toEqual(ZERO);
    expect(['', null]).toContain(n.guc);
  });
  it("A's request throws: the next person on the same connection inherits nothing", async () => {
    let p1 = 0;
    await expect(withUser(one, w.ben, async (c) => { p1 = await pid(c); expect((await seen(c)).pages).toBeGreaterThan(0); throw new Error('boom'); })).rejects.toThrow('boom');
    const n = await withUser(one, null, async (c) => ({ p: await pid(c), s: await seen(c) }));
    expect(n.p).toBe(p1); expect(n.s).toEqual(ZERO);
    expect(await withUser(one, w.cleo, async (c) => seen(c))).toEqual(ZERO);
  });
  it("A's statement fails (transaction aborted): the next person on the same connection sees only their own", async () => {
    let p1 = 0;
    await expect(withUser(one, w.ben, async (c) => { p1 = await pid(c); await c.query('select 1/0'); })).rejects.toThrow(/division by zero/);
    const n = await withUser(one, null, async (c) => ({ p: await pid(c), s: await seen(c) }));
    expect(n.p).toBe(p1); expect(n.s).toEqual(ZERO);
    expect(await withUser(one, w.cleo, async (c) => seen(c))).toEqual(ZERO);
  });
  it("A's prepared statements left on the connection run for B and for nobody with B's / no rights", async () => {
    const stmt = (t: string) => ({ name: `left_${t}`, text: `select count(*)::int n from nyx.${t}` });
    const tables = ['pages', 'proposals', 'page_versions'];
    const p1 = await withUser(one, w.ben, async (c) => {
      await c.query('set local plan_cache_mode = force_generic_plan');
      for (const t of tables) for (let i = 0; i < 7; i++) expect((await c.query(stmt(t))).rows[0].n).toBeGreaterThan(0);
      return pid(c);
    });
    for (const who of [null, w.cleo]) {
      await withUser(one, who, async (c) => {
        expect(await pid(c)).toBe(p1);
        await c.query('set local plan_cache_mode = force_generic_plan');
        for (const t of tables) expect((await c.query(stmt(t))).rows[0].n).toBe(0);
      });
    }
  });
});

describe('person set late, empty, or unknown', () => {
  it('late: 0 rows until the user is set inside the transaction; after commit, back to 0 on the same connection', async () => {
    let p1 = 0;
    await withUser(one, null, async (c) => {
      p1 = await pid(c);
      expect(await seen(c)).toEqual(ZERO);
      await c.query("select set_config('nyx.user_id', $1, true)", [w.ben]);
      expect((await seen(c)).pages).toBeGreaterThan(0);
    });
    const after = await withUser(one, null, async (c) => ({ p: await pid(c), s: await seen(c) }));
    expect(after.p).toBe(p1); expect(after.s).toEqual(ZERO);
  });
  it('empty string and an unknown uuid see nothing', async () => {
    for (const v of ['', '11111111-2222-4333-8444-555555555555']) {
      await withUser(one, null, async (c) => {
        await c.query("select set_config('nyx.user_id', $1, true)", [v]);
        expect(await seen(c)).toEqual(ZERO);
        expect((await c.query('select nyx.me() m, nyx.my_teams() t, nyx.my_curator_teams() ct')).rows[0]).toEqual({ m: null, t: [], ct: [] });
      });
    }
  });
});
