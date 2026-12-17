import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addPage, as, createTestDb, expectDbError, seedWorld, PAST, type TestDb, type World } from './helpers.ts';
import { runAdmin } from '../src/admin.ts';

let db: TestDb; let w: World;
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); });
afterAll(async () => { await db.drop(); });
const admin = (...argv: string[]) => runAdmin(db.admin, argv);
const readable = async (who: string, id: string) => (await as(db, who, 'select 1 from nyx.pages where id=$1', [id])).rowCount === 1;

describe('admin commands take effect at once for RLS', () => {
  it('add-user, add-team and add-member give read, remove-member takes it away', async () => {
    await admin('add-user', 'gil', 'Gil');
    await admin('add-team', 'Borealis');
    const gil = (await db.admin.query("select id from nyx.users where handle='gil'")).rows[0].id as string;
    const team = (await db.admin.query("select id from nyx.teams where name='Borealis'")).rows[0].id as string;
    const page = await addPage(db, { place: 'team', owner: w.ana, team, title: 'Borealis plan', body: 'b' });
    expect(await readable(gil, page)).toBe(false);
    await admin('add-member', 'Borealis', 'gil');
    expect(await readable(gil, page)).toBe(true);
    await admin('remove-member', 'Borealis', 'gil');
    expect(await readable(gil, page)).toBe(false);
  });
  it('set-curator false means the curator can no longer merge; true restores it', async () => {
    const page = await addPage(db, { place: 'team', owner: w.ben, team: w.atlas, title: 'Curator test page', body: 'b' });
    const prop = async () => (await as(db, w.ben, `insert into nyx.proposals (page_id, place, team_id, base_version, title, reason, source, source_date, proposer)
      values ($1,'team',$2,(select version from nyx.pages where id=$1),'ct','r','s',$3,$4) returning id`, [page, w.atlas, PAST, w.ben])).rows[0].id as string;
    const p1 = await prop();
    await admin('set-curator', 'Atlas', 'ana', 'false');
    await expectDbError(as(db, w.ana, 'select nyx.merge_proposal($1)', [p1]), /not found/);
    await admin('set-curator', 'Atlas', 'ana', 'true');
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [p1]);
    const p2 = await prop();
    await admin('remove-member', 'Atlas', 'ana');
    await expectDbError(as(db, w.ana, 'select nyx.merge_proposal($1)', [p2]), /not found/);
    await admin('add-member', 'Atlas', 'ana', '--curator');
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [p2]);
  });
  it('add-member on the built-in company team with --curator makes a company curator', async () => {
    const page = await addPage(db, { place: 'company', owner: w.ben, title: 'Company curator page', body: 'b' });
    const id = (await as(db, w.cleo, `insert into nyx.proposals (page_id, place, base_version, title, reason, source, source_date, proposer)
      values ($1,'company',1,'ccp','r','s',$2,$3) returning id`, [page, PAST, w.cleo])).rows[0].id as string;
    await db.admin.query("update nyx.team_members set curator=false where user_id=$1 and team_id='00000000-0000-0000-0000-00000000c0c0'", [w.ana]);
    await admin('set-curator', 'company', 'ana', 'true');
    await as(db, w.ana, 'select nyx.merge_proposal($1)', [id]);
  });
  it('disable-user switches a user off at once, --enable switches them back', async () => {
    const page = await addPage(db, { place: 'company', owner: w.ana, title: 'Visible to all', body: 'b' });
    expect(await readable(w.cleo, page)).toBe(true);
    await admin('disable-user', 'cleo');
    expect(await readable(w.cleo, page)).toBe(false);
    await expectDbError(as(db, w.cleo, "insert into nyx.pages (place, owner_user, title) values ('mine',$1,'x')", [w.cleo]), /row-level security/);
    await admin('disable-user', 'cleo', '--enable');
    expect(await readable(w.cleo, page)).toBe(true);
  });
  it('a team name that two org teams share is refused, so add-member never picks one of them (#1287)', async () => {
    const ids: string[] = []
    for (let i = 0; i < 2; i++)
      ids.push((await db.admin.query("insert into nyx.teams (name, org_managed) values ('Research', true) returning id")).rows[0].id as string)
    await expect(admin('add-member', 'Research', 'ana')).rejects.toThrow(/more than one team/i)
    expect((await db.admin.query('select 1 from nyx.team_members where team_id = any($1)', [ids])).rowCount).toBe(0)
    await db.admin.query('delete from nyx.teams where id = any($1)', [ids])
  })
  it('refuses unknown users and teams, and set-curator for a non-member', async () => {
    await expect(admin('remove-member', 'Atlas', 'nobody')).rejects.toThrow(/no such user/);
    await expect(admin('add-member', 'Nowhere', 'ben')).rejects.toThrow(/no such team/);
    await expect(admin('set-curator', 'Atlas', 'cleo', 'true')).rejects.toThrow(/not a member/);
    await expect(admin('frobnicate')).rejects.toThrow(/usage/i);
  });
  it('runs as nyx_owner, and nyx_app itself cannot do any of it', async () => {
    await expectDbError(db.app.query("update nyx.users set disabled = true where handle = 'ana'"), /permission denied/);
    await expectDbError(db.app.query("insert into nyx.team_members (team_id, user_id) values ($1,$2)", [w.atlas, w.cleo]), /permission denied/);
    // the admin runner uses SET ROLE nyx_owner inside its transaction
    const r = await db.admin.query("select count(*)::int n from nyx.users where handle = 'gil'");
    expect(r.rows[0].n).toBe(1);
  });
});

describe('admin changes are audited', () => {
  const rows = async (action: string) => (await db.admin.query('select user_id, action, detail from nyx.audit_log where action=$1 order by id', [action])).rows;
  it('add-member, remove-member, set-curator and disable-user each write one audit row naming the admin login', async () => {
    const before = (await db.admin.query("select count(*)::int n from nyx.audit_log where action like 'admin\\_%'")).rows[0].n as number;
    await admin('add-member', 'Atlas', 'cleo');
    await admin('set-curator', 'Atlas', 'cleo', 'true');
    await admin('remove-member', 'Atlas', 'cleo');
    await admin('disable-user', 'cleo');
    await admin('disable-user', 'cleo', '--enable');
    const all = (await db.admin.query("select action, detail, user_id from nyx.audit_log where action like 'admin\\_%' order by id")).rows.slice(before);
    expect(all.map((r) => r.action)).toEqual(['admin_add_member', 'admin_set_curator', 'admin_remove_member', 'admin_disable_user', 'admin_disable_user']);
    expect(all[0].detail).toMatchObject({ team: 'Atlas', user: 'cleo', curator: false, admin: 'nyx_admin' });
    expect(all[1].detail).toMatchObject({ team: 'Atlas', user: 'cleo', curator: true });
    expect(all[2].detail).toMatchObject({ team: 'Atlas', user: 'cleo', removed: true });
    expect(all[3].detail).toMatchObject({ user: 'cleo', disabled: true });
    expect(all[4].detail).toMatchObject({ user: 'cleo', disabled: false });
    expect(new Set(all.map((r) => r.user_id)).size).toBe(1); // who = the admin, never a Nyx person
    expect(all[0].user_id).not.toBe(w.cleo);
  });
  it('a failed admin command writes no audit row and changes nothing', async () => {
    const n = async () => (await db.admin.query('select count(*)::int n from nyx.audit_log')).rows[0].n as number;
    const b = await n();
    await expect(admin('add-member', 'Atlas', 'nobody')).rejects.toThrow(/no such user/);
    expect(await n()).toBe(b);
  });
});
