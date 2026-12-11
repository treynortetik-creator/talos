// nyx.import_shared_write, called as the app role: it must write only the shapes the app writes, and only what the caller imported.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withUser } from '../src/db.ts';
import { COMPANY_TEAM, createTestDb, expectDbError, seedWorld, type TestDb, type World } from './helpers.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1, $2, true)', [w.atlas, w.cleo]); });
afterAll(async () => { await db.drop(); });

const call = (c: pg.PoolClient, kind: string, place: string, team: string | null, sid: string, body = 'text', expect: number | null = null) =>
  c.query('select * from nyx.import_shared_write($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
    [kind, place, team, sid, `Title ${sid}`, '', [], body, null, 'wiki: x', '2025-01-01', null, null, null, null, expect, false]);
const as = <T>(u: string | null, f: (c: pg.PoolClient) => Promise<T>) => withUser(db.app, u, f);

describe('import_shared_write as the app role', () => {
  it('refuses a team page with the company\'s id, a non-curator, nobody, Mine, and a made-up kind', async () => {
    await expectDbError(as(w.ana, (c) => call(c, 'create', 'team', COMPANY_TEAM, 'upload/x.md')), /not allowed/);
    await expectDbError(as(w.ben, (c) => call(c, 'create', 'team', w.atlas, 'upload/x.md')), /not allowed/);
    await expectDbError(as(w.ben, (c) => call(c, 'create', 'company', null, 'upload/x.md')), /not allowed/);
    await expectDbError(as(null, (c) => call(c, 'create', 'team', w.atlas, 'upload/x.md')), /not allowed/);
    await expectDbError(as(w.ana, (c) => call(c, 'create', 'mine', null, 'upload/x.md')), /not allowed/);
    await expectDbError(as(w.ana, (c) => call(c, 'delete', 'team', w.atlas, 'upload/x.md')), /bad kind/);
    expect((await db.admin.query("select count(*)::int n from nyx.pages where source_id = 'upload/x.md'")).rows[0].n).toBe(0);
  });
  it('a curator can overwrite only what that curator imported, never another curator\'s page', async () => {
    const made = (await as(w.cleo, (c) => call(c, 'create', 'team', w.atlas, 'upload/c.md', 'cleo text'))).rows[0];
    expect(made.version).toBe(1);
    // ana is a curator of the same team, and is refused: no row, nothing changed
    expect((await as(w.ana, (c) => call(c, 'update', 'team', w.atlas, 'upload/c.md', 'overwritten by ana', 1))).rows).toHaveLength(0);
    expect((await db.admin.query('select body, version from nyx.pages where id = $1', [made.id])).rows[0]).toEqual({ body: 'cleo text', version: 1 });
    // the one who imported it can
    const mine = (await as(w.cleo, (c) => call(c, 'update', 'team', w.atlas, 'upload/c.md', 'cleo again', 1))).rows[0];
    expect(mine.version).toBe(2);
    // and a create over a page someone else made is the answer "no row"
    expect((await as(w.ana, (c) => call(c, 'create', 'team', w.atlas, 'upload/c.md'))).rows).toHaveLength(0);
  });
  it('leaves the transaction\'s History settings as it found them', async () => {
    const r = await as(w.ana, async (c) => {
      await c.query("select set_config('nyx.v_via', 'web', true)");
      await call(c, 'create', 'team', w.atlas, 'upload/v.md');
      return (await c.query("select current_setting('nyx.v_via', true) as via, current_setting('nyx.v_kind', true) as kind")).rows[0];
    });
    expect(r).toEqual({ via: 'web', kind: '' });
    expect((await db.admin.query("select v.kind, v.via from nyx.page_versions v join nyx.pages p on p.id = v.page_id where p.source_id = 'upload/v.md'")).rows).toEqual([{ kind: 'import', via: 'import' }]);
  });
});
