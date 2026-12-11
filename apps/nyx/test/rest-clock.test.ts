import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';

// A database that was only migrated, as in production: nyx.now() is now(), and nothing a session sets moves it.
let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb({ fakeNow: false }); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });

describe('S1: the proposal clock in production', () => {
  it('nyx.now() ignores the nyx.now setting, set for the session or for the transaction', async () => {
    const c = await db.app.connect();
    try {
      await c.query("set nyx.now = '3999-01-01T00:00:00Z'");
      const a = (await c.query('select nyx.now() as t, now() as n')).rows[0];
      expect(Math.abs(new Date(a.t).getTime() - new Date(a.n).getTime())).toBeLessThan(5000);
      await c.query('begin'); await c.query("select set_config('nyx.now', '2400-01-01T00:00:00Z', true)");
      const b = (await c.query('select nyx.now() as t, now() as n')).rows[0];
      await c.query('rollback');
      expect(Math.abs(new Date(b.t).getTime() - new Date(b.n).getTime())).toBeLessThan(5000);
    } finally { c.release(true); }
  });
  it('so a session cannot expire or revive a proposal; PUBLIC cannot execute nyx.now(), nyx_app can', async () => {
    const page = (await db.admin.query("insert into nyx.pages (place, owner_user, team_id, title, body, source, source_date) values ('team',$1,$2,'P','b','s','2001-01-01') returning id", [w.ana, w.atlas])).rows[0].id;
    const pid = (await as(db, w.ben, `insert into nyx.proposals (page_id, place, team_id, base_version, body, reason, source, source_date, proposer)
      values ($1,'team',$2,1,'x','r','s','2001-01-01',$3) returning id`, [page, w.atlas, w.ben])).rows[0].id;
    const c = await db.app.connect();
    try {
      await c.query("set nyx.now = '3999-01-01T00:00:00Z'");
      expect((await c.query('select nyx.expire_proposals() as n')).rows[0].n).toBe(0);
    } finally { c.release(true); }
    expect((await db.admin.query('select state from nyx.proposals where id = $1', [pid])).rows[0].state).toBe('open');
    const acl = (await db.admin.query("select has_function_privilege('public', 'nyx.now()', 'execute') as pub, has_function_privilege('nyx_app', 'nyx.now()', 'execute') as app")).rows[0];
    expect(acl).toEqual({ pub: false, app: true });
  });
});
