// Proof that a restored database is the database that was backed up and still enforces who may see what.
// Used by test/restore.test.ts and by the restore proof run. Returns counts only: never a title, a body, an address or a secret.
import pg from 'pg';
import { checkForceRls, checkRoles } from './migrate.ts';

const tables = async (c: pg.Pool) => (await c.query("select relname from pg_class where relnamespace = 'nyx'::regnamespace and relkind = 'r' order by 1")).rows.map((r) => r.relname as string);
async function counts(c: pg.Pool): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of await tables(c)) out[`nyx.${t}`] = Number((await c.query(`select count(*) as n from nyx.${t}`)).rows[0].n);
  out['public.nyx_migrations'] = Number((await c.query('select count(*) as n from public.nyx_migrations')).rows[0].n);
  return out;
}

/** What each person may see, worked out from the raw rows (as admin), independent of the policies. */
async function expectedVisible(admin: pg.Pool, userId: string | null, disabled: boolean): Promise<number> {
  if (!userId || disabled) return 0;
  const r = await admin.query(
    `select count(*)::int as n from nyx.pages p where p.place = 'company' or (p.place = 'mine' and p.owner_user = $1)
       or (p.place = 'team' and p.team_id in (select team_id from nyx.team_members where user_id = $1))`, [userId]);
  return r.rows[0].n;
}

export interface Proof { tables: number; rows: number; pages: number; people: number; embeddings: number; checks: string[] }

export async function proveRestored(src: pg.Pool, restoredAdmin: pg.Pool, restoredApp: pg.Pool): Promise<Proof> {
  const checks: string[] = [];
  const ok = (name: string, cond: boolean) => { if (!cond) throw new Error(`restore proof failed: ${name}`); checks.push(name); };

  const a = await counts(src), b = await counts(restoredAdmin);
  ok('every nyx table has the same row count as the source', JSON.stringify(a) === JSON.stringify(b));
  const byPlace = async (c: pg.Pool) => JSON.stringify((await c.query("select place, status, count(*)::int as n from nyx.pages group by 1, 2 order by 1, 2")).rows);
  ok('page counts match by place and status', (await byPlace(src)) === (await byPlace(restoredAdmin)));

  await checkRoles(restoredAdmin as never);
  ok('the two roles are what they must be', true);
  await checkForceRls(restoredAdmin as never);
  ok('row-level security is enabled and forced on every table', true);

  const people = (await restoredAdmin.query('select id, disabled from nyx.users order by id')).rows;
  const hasEmb = (await restoredAdmin.query("select to_regclass('nyx.page_embeddings') is not null as t")).rows[0].t as boolean;
  const asUser = async <T>(id: string | null, fn: (c: pg.PoolClient) => Promise<T>) => {
    const c = await restoredApp.connect();
    try {
      await c.query('begin');
      if (id) await c.query("select set_config('nyx.user_id', $1, true)", [id]);
      const out = await fn(c);
      await c.query('rollback');
      return out;
    } finally { c.release(); }
  };
  for (const p of [...people, { id: null, disabled: false }]) {
    const want = await expectedVisible(restoredAdmin, p.id, p.disabled);
    const got = await asUser(p.id, async (c) => Number((await c.query('select count(*) as n from nyx.pages')).rows[0].n));
    if (got !== want) throw new Error(`restore proof failed: a person sees ${got} pages, should see ${want}`);
    if (hasEmb) {
      const e = await asUser(p.id, async (c) => Number((await c.query('select count(*) as n from nyx.page_embeddings')).rows[0].n));
      const wantE = p.id && !p.disabled ? Number((await restoredAdmin.query(
        `select count(*)::int as n from nyx.page_embeddings e join nyx.pages p on p.id = e.page_id where p.place = 'company' or (p.place = 'mine' and p.owner_user = $1)
           or (p.place = 'team' and p.team_id in (select team_id from nyx.team_members where user_id = $1))`, [p.id])).rows[0].n) : 0;
      if (e !== wantE) throw new Error(`restore proof failed: a person sees ${e} embeddings, should see ${wantE}`);
    }
  }
  ok('each person (and nobody, and a disabled person) sees exactly the pages their place allows', true);
  if (hasEmb) ok('embeddings are reachable only through pages the person can see', true);

  const refused = async (sql: string) => { try { await asUser(null, (c) => c.query(sql)); return false; } catch { return true; } };
  ok('nyx_app cannot become nyx_owner', await refused('set role nyx_owner'));
  ok('nyx_app cannot delete audit rows', await refused('delete from nyx.audit_log'));
  ok('nyx_app cannot delete pages', await refused('delete from nyx.pages'));
  ok('nyx_app cannot read session hashes directly', await refused('select * from nyx.sessions'));

  return { tables: Object.keys(b).length - 1, rows: Object.values(b).reduce((x, y) => x + y, 0), pages: Number((await restoredAdmin.query('select count(*) as n from nyx.pages')).rows[0].n),
    people: people.length, embeddings: hasEmb ? Number((await restoredAdmin.query('select count(*) as n from nyx.page_embeddings')).rows[0].n) : 0, checks };
}
