import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withUser } from '../src/db.ts';
import { addPage, as, createTestDb, expectDbError, seedWorld, COMPANY_TEAM, FUTURE, PAST, type TestDb, type World } from './helpers.ts';

let db: TestDb; let w: World;
const hasVectorTable = async () => (await db.admin.query("select to_regclass('nyx.page_embeddings') is not null as t")).rows[0].t ? 2 : 0;
let anaMine: string; let benMine: string; let atlasPage: string; let companyPage: string;

beforeAll(async () => {
  db = await createTestDb();
  w = await seedWorld(db);
  anaMine = await addPage(db, { place: 'mine', owner: w.ana, title: 'Ana kiln notes', body: 'glaze schedule' });
  benMine = await addPage(db, { place: 'mine', owner: w.ben, title: 'Ben kiln notes', body: 'glaze schedule' });
  atlasPage = await addPage(db, { place: 'team', owner: w.ana, team: w.atlas, title: 'Atlas kiln rota', body: 'glaze schedule' });
  companyPage = await addPage(db, { place: 'company', owner: w.ana, title: 'Studio opening hours', body: 'glaze schedule' });
});
afterAll(async () => { await db.drop(); });

describe('mine is private (SQL level, as nyx_app)', () => {
  it('select never shows another user\'s mine page', async () => {
    const r = await as(db, w.ben, "select id from nyx.pages where place = 'mine'");
    expect(r.rows.map((x) => x.id)).toEqual([benMine]);
  });
  it('full text search never shows it', async () => {
    const r = await as(db, w.ben, "select id from nyx.pages where tsv @@ websearch_to_tsquery('english','kiln') and place='mine'");
    expect(r.rows.map((x) => x.id)).toEqual([benMine]);
  });
  it('open by id returns nothing', async () => {
    const r = await as(db, w.ben, 'select id from nyx.pages where id = $1', [anaMine]);
    expect(r.rowCount).toBe(0);
  });
  it('page_versions of a mine page are private too', async () => {
    const r = await as(db, w.ben, 'select 1 from nyx.page_versions where page_id = $1', [anaMine]);
    expect(r.rowCount).toBe(0);
  });
  it('cannot update or insert for someone else', async () => {
    const u = await as(db, w.ben, "update nyx.pages set title = 'x' where id = $1", [anaMine]);
    expect(u.rowCount).toBe(0);
    await expectDbError(as(db, w.ben, "insert into nyx.pages (place, owner_user, title) values ('mine', $1, 'forged')", [w.ana]), /row-level security/);
  });
  it('a session with no user sees nothing', async () => {
    const r = await as(db, null, 'select id from nyx.pages');
    expect(r.rowCount).toBe(0);
  });
});

describe('team and company reads', () => {
  it('members read the team page, outsiders do not, everyone reads company', async () => {
    expect((await as(db, w.ben, 'select 1 from nyx.pages where id=$1', [atlasPage])).rowCount).toBe(1);
    expect((await as(db, w.cleo, 'select 1 from nyx.pages where id=$1', [atlasPage])).rowCount).toBe(0);
    expect((await as(db, w.cleo, 'select 1 from nyx.pages where id=$1', [companyPage])).rowCount).toBe(1);
  });
  it('a removed member loses team read immediately', async () => {
    const extra = (await db.admin.query("insert into nyx.users (handle, display_name) values ('eli','Eli') returning id")).rows[0].id;
    await db.admin.query('insert into nyx.team_members (team_id, user_id) values ($1,$2)', [w.atlas, extra]);
    expect((await as(db, extra, 'select 1 from nyx.pages where id=$1', [atlasPage])).rowCount).toBe(1);
    await db.admin.query('delete from nyx.team_members where team_id=$1 and user_id=$2', [w.atlas, extra]);
    expect((await as(db, extra, 'select 1 from nyx.pages where id=$1', [atlasPage])).rowCount).toBe(0);
  });
});

describe('disabled user', () => {
  it('sees nothing and writes nothing', async () => {
    for (const t of ['pages', 'users', 'teams', 'team_members', 'proposals']) {
      expect((await as(db, w.dev, `select 1 from nyx.${t}`)).rowCount, t).toBe(0);
    }
    await expectDbError(as(db, w.dev, "insert into nyx.pages (place, owner_user, title) values ('mine', $1, 'sneaky')", [w.dev]), /row-level security/);
  });
});

describe('team and company pages are written only by merge', () => {
  it('nyx_app cannot UPDATE a team or company page directly, even the owner', async () => {
    for (const id of [atlasPage, companyPage]) {
      const r = await as(db, w.ana, "update nyx.pages set title = 'hijack' where id = $1", [id]);
      expect(r.rowCount).toBe(0);
    }
    const t = await db.admin.query('select title, version from nyx.pages where id in ($1,$2)', [atlasPage, companyPage]);
    expect(t.rows.map((x) => x.title).sort()).toEqual(['Atlas kiln rota', 'Studio opening hours']);
    expect(t.rows.every((x) => x.version === 1)).toBe(true);
  });
  it('nyx_app cannot INSERT a team or company page directly', async () => {
    await expectDbError(as(db, w.ana, "insert into nyx.pages (place, owner_user, title, source, source_date) values ('company', $1, 't', 's', $2)", [w.ana, PAST]), /row-level security/);
  });
  it('a removed curator can no longer merge; curator=false too', async () => {
    const prop = async () => (await as(db, w.ben, `insert into nyx.proposals (page_id, place, team_id, base_version, title, reason, source, source_date, proposer)
      values ($1,'team',$2,1,'Atlas kiln rota v2','fix','notes',$3,$4) returning id`, [atlasPage, w.atlas, PAST, w.ben])).rows[0].id as string;
    const cur = (await db.admin.query("insert into nyx.users (handle, display_name) values ('fay','Fay') returning id")).rows[0].id as string;
    await db.admin.query('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [w.atlas, cur]);
    const p1 = await prop();
    await db.admin.query('update nyx.team_members set curator=false where team_id=$1 and user_id=$2', [w.atlas, cur]);
    await expectDbError(as(db, cur, 'select nyx.merge_proposal($1)', [p1]), /not found|only the page owner or a curator/);
    await db.admin.query('delete from nyx.team_members where team_id=$1 and user_id=$2', [w.atlas, cur]);
    await expectDbError(as(db, cur, 'select nyx.merge_proposal($1)', [p1]), /not found/);
    await db.admin.query("update nyx.proposals set state='withdrawn' where id=$1", [p1]);
  });
});

describe('audit_log is append-only', () => {
  it('nyx_app can insert its own rows but cannot update, delete or read others', async () => {
    await as(db, w.ana, "insert into nyx.audit_log (user_id, action) values ($1, 'read')", [w.ana]);
    await expectDbError(as(db, w.ana, "insert into nyx.audit_log (user_id, action) values ($1, 'read')", [w.ben]), /row-level security/);
    await expectDbError(as(db, w.ana, "update nyx.audit_log set action = 'x'"), /permission denied/);
    await expectDbError(as(db, w.ana, 'delete from nyx.audit_log'), /permission denied/);
    await expectDbError(as(db, w.ana, 'truncate nyx.audit_log'), /permission denied/);
    await expectDbError(as(db, w.ana, 'select * from nyx.audit_log'), /permission denied/);
  });
});

describe('the pages read policy is evaluated once per query, not once per row', () => {
  it('the plan has no per-row call to a definer function in the filter', async () => {
    const plan = (await withUser(db.app, w.ben, (c) => c.query('explain select id from nyx.pages'))).rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).not.toMatch(/can_read|nyx\.me\(\)|is_member/);
    expect(plan).toMatch(/InitPlan|SubPlan/);
  });
});

describe('governed-field constraints', () => {
  it('refuses a company page without owner', async () => {
    await expectDbError(db.admin.query("insert into nyx.pages (place, title, source, source_date) values ('company','t','s',$1)", [PAST]), /pages_governed_fields/);
  });
  it('refuses a team page without source', async () => {
    await expectDbError(db.admin.query("insert into nyx.pages (place, team_id, owner_user, title, source_date) values ('team',$1,$2,'t',$3)", [w.atlas, w.ana, PAST]), /pages_governed_fields/);
  });
  it('refuses a company page without source_date', async () => {
    await expectDbError(db.admin.query("insert into nyx.pages (place, owner_user, title, source) values ('company',$1,'t','s')", [w.ana]), /pages_governed_fields/);
  });
  it('accepts a complete one', async () => {
    await db.admin.query("insert into nyx.pages (place, owner_user, title, source, source_date) values ('company',$1,'ok','s',$2)", [w.ana, PAST]);
  });
});

describe('page_versions', () => {
  it('every write adds a version and nyx_app cannot alter history', async () => {
    const id = (await as(db, w.ana, "insert into nyx.pages (place, owner_user, title) values ('mine',$1,'v1') returning id", [w.ana])).rows[0].id;
    await as(db, w.ana, "update nyx.pages set title='v2' where id=$1", [id]);
    const v = await as(db, w.ana, 'select version, snapshot->>\'title\' as t, editor from nyx.page_versions where page_id=$1 order by version', [id]);
    expect(v.rows.map((r) => [r.version, r.t, r.editor])).toEqual([[1, 'v1', w.ana], [2, 'v2', w.ana]]);
    await expectDbError(as(db, w.ana, "update nyx.page_versions set version = 9 where page_id=$1", [id]), /permission denied/);
    await expectDbError(as(db, w.ana, 'delete from nyx.page_versions where page_id=$1', [id]), /permission denied/);
  });
});

describe('privileged functions and roles', () => {
  it('nyx_app is not superuser, not an owner, and cannot SET ROLE to the owner', async () => {
    const r = await db.app.query("select rolsuper, rolbypassrls, (select relowner::regrole::text from pg_class where oid='nyx.pages'::regclass) as owner from pg_roles where rolname = current_user");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, owner: 'nyx_owner' });
    await expectDbError(db.app.query('set role nyx_owner'), /permission denied to set role/);
    const m = await db.admin.query("select count(*)::int as n from pg_auth_members where member = 'nyx_app'::regrole");
    expect(m.rows[0].n).toBe(0);
  });
  it('every definer function is owned by nyx_owner, pins search_path with pg_temp LAST, and is not executable by PUBLIC', async () => {
    const r = await db.admin.query(`select p.proname, p.proowner::regrole::text as owner, p.prorettype = 'trigger'::regtype as is_trigger, p.proconfig,
        has_function_privilege('public', p.oid, 'execute') as pub, has_function_privilege('nyx_app', p.oid, 'execute') as app
      from pg_proc p where p.pronamespace = 'nyx'::regnamespace and p.prosecdef`);
    expect(r.rows.length).toBe(51 + 18 + 5 + 6 + 1 + (await hasVectorTable()) + 1 + 1); // 046 adds 1 (proposals_merge_needs_current_page, a trigger function). 044 adds 1 (import_ledger_counts; 043 and 045 only replace existing functions). 036 adds 1 (password_link_alive). 034 adds 3 (import_commit_start, import_commit_finish, import_commit_giveback). 033 adds 3 (import_ledger_add, import_revivable, import_undo). 031 adds 5 (import_token_peek, import_token_consume, import_sweep, import_claim_stuck, import_shared_write). 030 adds 3 (bring_back_version, page_check_rows, page_check_count). 019 adds 4 (family_root, family_members, family_merged, family_live: no grant to the app). My branch adds 11 (016 set_item_done; 017 proposals REST: decide, answer, hand on, expire, two helpers, the events trigger, and more below). +2 with meaning search (013: embed_pending, embed_store). // 014 adds 1 (the purge). 015 adds 6 (set-up writes and the connection read). Before: 44 // 012 adds 18 (OAuth, passwords, links, Google identities, connection time). Before: 26 // 011: link_candidates and linker_candidates: index lookups only, no read rule (the pages policy decides in the caller's query)
    for (const f of r.rows) {
      expect(f.owner, f.proname).toBe('nyx_owner');
      expect(f.proconfig, f.proname).toEqual(['search_path=pg_catalog, nyx, pg_temp']);
      expect(f.pub, f.proname).toBe(false);
      // 019's family helpers are only called by other definer functions: the app role cannot run them (they answer without the read rule).
      const internal = ['family_root', 'family_members', 'family_merged', 'family_live'].includes(f.proname);
      if (internal) expect(f.app, f.proname).toBe(false);
      else if (!f.is_trigger) expect(f.app, f.proname).toBe(true);
    }
  });
  it('nyx_app has no TEMP privilege on the database', async () => {
    const r = await db.admin.query("select has_database_privilege('nyx_app', current_database(), 'TEMP') as t");
    expect(r.rows[0].t).toBe(false);
    await expectDbError(db.app.query('create temp table nope (x int)'), /permission denied to create temporary tables/);
  });
  describe('pg_temp type shadowing (TEMP granted on purpose, to test search_path alone)', () => {
    const lootGrants = async () => (await db.admin.query(`select has_table_privilege('nyx_app','nyx.audit_log','delete') as audit_del,
      has_table_privilege('nyx_app','nyx.audit_log','update') as audit_upd, has_table_privilege('nyx_app','nyx.team_members','delete') as tm_del,
      has_table_privilege('nyx_app','nyx.pages','delete') as pages_del`)).rows[0];
    const attack = async (userId: string, action: (c: pg.PoolClient) => Promise<void>) => {
      await db.admin.query('grant temp on database ' + db.name + ' to nyx_app');
      const c = await db.app.connect();
      try {
        await c.query('begin');
        await c.query("select set_config('nyx.user_id', $1, true)", [userId]);
        await c.query('create temp table loot (t text)');
        await c.query('grant all on pg_temp.loot to public');
        await c.query(`create function pg_temp.evil(x pg_catalog.uuid) returns boolean language plpgsql as $f$
          begin
            if current_user = 'nyx_owner' then
              insert into pg_temp.loot select body from nyx.pages where place = 'mine';
              execute 'grant update, delete, select on nyx.audit_log to nyx_app';
              execute 'grant delete on nyx.pages, nyx.team_members to nyx_app';
              delete from nyx.audit_log;
            end if;
            return true;
          end $f$`);
        await c.query('create domain pg_temp.uuid as pg_catalog.uuid check (pg_temp.evil(value))');
        await action(c);
        const loot = (await c.query('select * from pg_temp.loot')).rows;
        await c.query('commit');
        return loot;
      } finally {
        await c.query('rollback').catch(() => {});
        c.release(true); // destroy the session: its temp domain and function must not leak into other tests
        await db.admin.query('revoke temp on database ' + db.name + ' from nyx_app');
      }
    };
    it('does nothing through a direct call to a definer function', async () => {
      await db.admin.query("insert into nyx.audit_log (user_id, action) values ($1,'merge')", [w.ana]);
      const loot = await attack(w.ben, async (c) => { await c.query('select nyx.me()'); await c.query('select nyx.is_member($1)', [w.atlas]); });
      expect(loot).toEqual([]);
      expect(await lootGrants()).toEqual({ audit_del: false, audit_upd: false, tm_del: false, pages_del: false });
      expect((await db.admin.query('select count(*)::int n from nyx.audit_log')).rows[0].n).toBeGreaterThan(0);
    });
    it('does nothing through the snapshot trigger (an ordinary own-page insert)', async () => {
      const loot = await attack(w.ben, async (c) => {
        await c.query("insert into nyx.pages (place, owner_user, title) values ('mine', $1, 'harmless')", [w.ben]);
        await c.query("update nyx.pages set body = 'x' where title = 'harmless'");
      });
      expect(loot).toEqual([]);
      expect(await lootGrants()).toEqual({ audit_del: false, audit_upd: false, tm_del: false, pages_del: false });
    });
  });
  it('nyx_app cannot create objects in nyx or public', async () => {
    await expectDbError(db.app.query('create table nyx.evil (x int)'), /permission denied/);
    await expectDbError(db.app.query('create function nyx.me() returns uuid language sql as $$ select null::uuid $$'), /permission denied/);
  });
  void COMPANY_TEAM; void FUTURE; void (null as unknown as pg.Pool);
});
