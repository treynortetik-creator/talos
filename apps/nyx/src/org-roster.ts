import type pg from 'pg';
import { z } from 'zod';
import { endUserSessions } from './admin.ts';
import { withUser } from './db.ts';

export const rosterMember = z.strictObject({
  membership: z.uuid(),
  issuer: z.string().min(1).max(2048),
  subject: z.string().min(1).max(255),
  name: z.string().trim().min(1).max(200),
  revision: z.number().int().positive(),
  status: z.enum(['active', 'suspended', 'departed']),
  companyCurator: z.boolean().default(false),
  teams: z
    .array(z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(200), curator: z.boolean() }))
    .max(500),
});
export type Member = z.input<typeof rosterMember>;
export class Conflict extends Error {}

export async function checkDeployment(pool: pg.Pool, org?: string) {
  const bound = (await pool.query('select org from nyx_org.deployment')).rows[0]?.org;
  if (bound && bound !== org) throw new Conflict('Configured org does not match the enrolled deployment');
}

export async function lockOrg(c: pg.PoolClient, org: string, initialize = false) {
  await c.query('select pg_advisory_xact_lock(73901)');
  if (
    initialize &&
    !(await c.query('select 1 from nyx_org.deployment')).rowCount &&
    (await c.query('select 1 from nyx.users limit 1')).rowCount
  )
    throw new Conflict('Enroll an empty deployment');
  if (initialize) await c.query('insert into nyx_org.deployment(org) values($1) on conflict do nothing', [org]);
  if (!(await c.query('select 1 from nyx_org.deployment where org=$1', [org])).rowCount)
    throw new Conflict('Wrong deployment');
}

// Each delivery replaces the complete team set for one Talos membership. Removal is terminal.
export async function applyRoster(
  pool: pg.Pool,
  org: string,
  input: Member,
  actor = 'talos',
  suspendOnly = false
): Promise<string> {
  const m = rosterMember.parse(input);
  return withUser(pool, null, async (c) => {
    await lockOrg(c, org, !suspendOnly);
    const prev = (
      await c.query(`select *, delivery=$2::jsonb as replay from nyx_org.members where membership=$1`, [
        m.membership,
        m,
      ])
    ).rows[0];
    if (suspendOnly && (!prev || m.status !== 'suspended'))
      throw new Conflict('Expected an existing membership to suspend');
    if (prev?.replay) return prev.user_id;
    if (
      prev &&
      (Number(prev.revision) >= m.revision ||
        prev.status === 'departed' ||
        prev.issuer !== m.issuer ||
        prev.subject !== m.subject)
    ) {
      throw new Conflict('Stale revision, departed membership or changed identity');
    }
    const disabled = m.status !== 'active';
    const uid =
      prev?.user_id ??
      (
        await c.query('insert into nyx.users(handle,display_name,disabled) values($1,$2,$3) returning id', [
          'member-' + m.membership,
          m.name,
          disabled,
        ])
      ).rows[0].id;
    await c.query(
      `insert into nyx_org.members(membership,user_id,issuer,subject,status,revision,delivery)
      values($1,$2,$3,$4,$5,$6,$7) on conflict(membership) do update set
      status=excluded.status,revision=excluded.revision,delivery=excluded.delivery,synced_at=now()`,
      [m.membership, uid, m.issuer, m.subject, m.status, m.revision, m]
    );
    if (disabled) {
      await endUserSessions(c, uid);
      await c.query('delete from nyx.import_tokens where user_id=$1', [uid]);
      await c.query(
        "update nyx.imports set state='cancelled' where user_id=$1 and state in ('uploading','previewed','committing')",
        [uid]
      );
    }
    await c.query('update nyx.users set disabled=$2,display_name=$3 where id=$1', [uid, disabled, m.name]);
    await c.query('delete from nyx.team_members where user_id=$1', [uid]);
    if (!disabled && m.companyCurator)
      await c.query(
        "insert into nyx.team_members(team_id,user_id,curator) values('00000000-0000-0000-0000-00000000c0c0',$1,true)",
        [uid]
      );
    if (!disabled)
      for (const t of m.teams) {
        if (t.id === '00000000-0000-0000-0000-00000000c0c0' || t.name === 'company')
          throw new Conflict('Reserved team');
        const team = await c.query(
          'insert into nyx.teams(id,name,org_managed) values($1,$2,true) on conflict(id) do update set name=excluded.name,org_managed=true returning id',
          [t.id, t.name]
        );
        await c.query('insert into nyx.team_members(team_id,user_id,curator) values($1,$2,$3)', [
          team.rows[0].id,
          uid,
          t.curator,
        ]);
      }
    await c.query('insert into nyx_org.events(operation,membership,actor) values($1,$2,$3)', [
      m.status,
      m.membership,
      actor,
    ]);
    return uid;
  });
}
