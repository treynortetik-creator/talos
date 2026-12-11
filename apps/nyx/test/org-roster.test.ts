import { afterAll, beforeAll, vi, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, addPage, as, type TestDb } from './helpers.ts';
import { applyRoster, checkDeployment } from '../src/org-roster.ts';
import { startSession, sessionUser } from '../src/session.ts';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.drop();
});
const org = 'example';
const member = {
  membership: randomUUID(),
  issuer: 'https://id.example.com',
  subject: 'worker',
  name: 'Example Member',
  revision: 1,
  status: 'active' as const,
  teams: [{ id: randomUUID(), name: 'Records', curator: false }],
};

it('replays deliveries, revokes access and retains ownership across rehire', async () => {
  const uid = await applyRoster(db.admin, org, member);
  expect(await applyRoster(db.admin, org, member)).toBe(uid);
  await expect(applyRoster(db.admin, org, { ...member, name: 'Changed' })).rejects.toThrow();
  const page = await addPage(db, { place: 'mine', owner: uid, title: 'Private record' });
  const sid = await startSession(db.app, uid);
  const suspended = { ...member, revision: 2, status: 'suspended' as const };
  await applyRoster(db.admin, org, suspended);
  expect(await sessionUser(db.app, sid!)).toBeNull();
  expect((await as(db, uid, 'select * from nyx.pages')).rowCount).toBe(0);
  expect((await db.admin.query('select * from nyx.team_members where user_id=$1', [uid])).rowCount).toBe(0);
  await expect(applyRoster(db.admin, org, member)).rejects.toThrow();
  const hire = { ...member, membership: randomUUID() };
  await expect(applyRoster(db.admin, org, hire)).rejects.toThrow();
  await applyRoster(db.admin, org, { ...member, revision: 3, status: 'departed' });
  await expect(applyRoster(db.admin, org, { ...member, revision: 4 })).rejects.toThrow();
  const fresh = await applyRoster(db.admin, org, hire);
  expect(fresh).not.toBe(uid);
  expect((await as(db, fresh, 'select id from nyx.pages where id=$1', [page])).rowCount).toBe(0);
  expect((await db.admin.query('select owner_user from nyx.pages where id=$1', [page])).rows[0].owner_user).toBe(uid);
  await expect(applyRoster(db.admin, 'different-org', { ...hire, revision: 2 })).rejects.toThrow();
});

it('keeps a renamed team and a later team with its old name separate', async () => {
  const firstTeam = { id: randomUUID(), name: 'Research', curator: false };
  const m = { ...member, membership: randomUUID(), subject: 'researcher', teams: [firstTeam] };
  const uid = await applyRoster(db.admin, org, m);
  const teamId = (await db.admin.query('select team_id from nyx.team_members where user_id=$1', [uid])).rows[0].team_id;
  const page = await addPage(db, { place: 'team', owner: uid, team: teamId, title: 'Research plan' });
  await applyRoster(db.admin, org, { ...m, revision: 2, teams: [{ ...firstTeam, name: 'Studies' }] });
  expect((await as(db, uid, 'select id from nyx.pages where id=$1', [page])).rowCount).toBe(1);
  const other = await applyRoster(db.admin, org, {
    ...m,
    membership: randomUUID(),
    subject: 'other',
    teams: [{ ...firstTeam, id: randomUUID() }],
  });
  expect((await as(db, other, 'select id from nyx.pages where id=$1', [page])).rowCount).toBe(0);
});

it('refuses standalone startup on an enrolled database', async () => {
  await expect(checkDeployment(db.app)).rejects.toThrow('deployment');
  await expect(checkDeployment(db.app, 'other')).rejects.toThrow('deployment');
  await checkDeployment(db.app, org);
});

it('resolves an org login only after an in-flight revocation commits', async () => {
  const { orgSignIn } = await import('../src/org-sign-in.ts');
  const m = { ...member, membership: randomUUID(), subject: 'in-flight', teams: [] };
  const uid = await applyRoster(db.admin, org, m);
  const c = await db.admin.connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(73901)');
    await c.query('update nyx.users set disabled=true where id=$1', [uid]);
    const login = orgSignIn(db.app, org, m.issuer, m.subject);
    await vi.waitFor(async () => {
      const r = await c.query(
        "select 1 from pg_locks where database=(select oid from pg_database where datname=current_database()) and locktype='advisory' and objid=73901 and not granted"
      );
      expect(r.rowCount).toBe(1);
    });
    await c.query('commit');
    expect(await login).toBeNull();
  } finally {
    await c.query('rollback');
    c.release();
  }
});

it('refuses to enroll a database with existing standalone users', async () => {
  const legacy = await createTestDb();
  try {
    await legacy.admin.query("insert into nyx.users(handle,display_name) values('local','Local')");
    await expect(applyRoster(legacy.admin, 'fresh', member)).rejects.toThrow('empty');
    expect((await legacy.admin.query('select * from nyx_org.deployment')).rowCount).toBe(0);
  } finally {
    await legacy.drop();
  }
});

it('accepts a new team before the previous holder of its name is renamed', async () => {
  const team = { id: randomUUID(), name: 'Engineering', curator: false };
  const first = { ...member, membership: randomUUID(), subject: 'first', teams: [team] };
  await applyRoster(db.admin, org, first);
  const secondTeam = { ...team, id: randomUUID() };
  const second = { ...member, membership: randomUUID(), subject: 'second', teams: [secondTeam] };
  await expect(applyRoster(db.admin, org, second)).resolves.toEqual(expect.any(String));
  await applyRoster(db.admin, org, { ...first, revision: 2, teams: [{ ...team, name: 'Platform' }] });
  const assigned = await db.admin.query('select team_id from nyx.team_members where user_id=$1', [
    await applyRoster(db.admin, org, second),
  ]);
  expect(assigned.rows).toEqual([{ team_id: secondTeam.id }]);
});
