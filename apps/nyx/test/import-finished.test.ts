// Migration 035: a ledger row covers only the run's own versions, and a finished run is frozen for the app (crafted data only).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';
import { FakeClock } from '../src/clock.ts';

let db: TestDb; let w: World; let api: Api; let clock: FakeClock; let ana: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  clock = new FakeClock(); clock.set(Date.now());
  api = await startApi(db, { clock, imports: { dir: scratch() } });
  ana = await new Client(api).signIn('ana');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const TEXT = (n: string) => `# ${n}\nInvented text of ${n}.\n`;
async function asApp<T>(user: string, fn: (q: (s: string, p?: unknown[]) => Promise<any[]>) => Promise<T>): Promise<T> {
  const c = await db.app.connect();
  try {
    await c.query('begin'); await c.query("select set_config('nyx.user_id', $1, true)", [user]);
    const out = await fn(async (s, p) => (await c.query(s, p)).rows);
    await c.query('commit'); return out;
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}
const row = async (id: string) => (await db.admin.query('select status, body, version from nyx.pages where id = $1', [id])).rows[0];
const ledger = async (run: string) => (await db.admin.query('select page_id, kind, from_version, to_version from nyx.import_pages where import_id = $1', [run])).rows;
async function benEdits(pageId: string, body: string) {
  const c = await db.admin.connect();
  try { await c.query('begin'); await c.query("select set_config('nyx.user_id', $1, true)", [w.ben]); await c.query('update nyx.pages set body = $2 where id = $1', [pageId, body]); await c.query('commit'); } finally { c.release(); }
}
async function doImport(files: Record<string, string>, place?: string) {
  const up = await uploadZip(ana, api, zipOf(files), place);
  expect(up.status, up.text).toBe(201);
  const cm = await ana.post(`/api/imports/${up.json.import.id}/commit`, {});
  expect(cm.status, cm.text).toBe(200);
  return up.json.import.id as string;
}
/** A second team run, claimed by the app (committing, committing_at stamped) but not yet written. */
async function claimedTeamRun(key: string) {
  const up = await uploadZip(ana, api, zipOf({ [`${key}/Other.md`]: TEXT(`Other${key}`) }), `team:${w.atlas}`);
  expect(up.status, up.text).toBe(201);
  const run = up.json.import.id as string;
  expect((await asApp(w.ana, (q) => q('select * from nyx.import_commit_start($1)', [run]))).length).toBe(1);
  await new Promise((r) => setTimeout(r, 20)); // the run's own writes come strictly after committing_at
  return run;
}
const finishAndUndo = async (run: string) => {
  expect((await asApp(w.ana, (q) => q('select nyx.import_commit_finish($1, $2::jsonb) as ok', [run, '{}'])))[0].ok).toBe(true);
  return ana.post(`/api/imports/${run}/undo`, {});
};

describe('N-a: a ledger row covers only the run\'s own versions', () => {
  it('"changed from v1 to v3" with another person\'s v3 is refused, and undo leaves that person\'s edit alone', async () => {
    await doImport({ 'NA/T.md': TEXT('TeamNA') }, `team:${w.atlas}`);
    const pg = (await db.admin.query("select id, version, source_id from nyx.pages where title = 'TeamNA' and team_id = $1", [w.atlas])).rows[0];
    const run = await claimedTeamRun('NA');
    // the app's own import write (v2), then Ben edits (v3)
    await asApp(w.ana, (q) => q("select * from nyx.import_shared_write('update','team',$1,$2,'TeamNA','o','{}','app write',null,'invented note','2002-02-02',null,null,null,null,$3,false)", [w.atlas, pg.source_id, pg.version]));
    await benEdits(pg.id, 'Ben after');
    const cur = await row(pg.id);
    expect(cur.version).toBe(pg.version + 2);
    await asApp(w.ana, (q) => q('select nyx.import_ledger_add($1,$2,$3,$4,$5)', [run, pg.id, 'changed', pg.version, cur.version]));
    expect(await ledger(run)).toEqual([]);
    const u = await finishAndUndo(run);
    expect(u.status, u.text).toBe(200);
    expect(u.json.undo.restored).toBe(0);
    expect(await row(pg.id)).toMatchObject({ status: 'current', body: 'Ben after', version: cur.version });
  });
  it('"created up to v2" with another person\'s v2 is refused, and undo does not archive the page', async () => {
    const run = await claimedTeamRun('NC');
    const made = await asApp(w.ana, (q) => q("select * from nyx.import_shared_write('create','team',$1,'wiki/NC/Made.md','MadeNC','o','{}','app write',null,'invented note','2002-02-02',null,null,null,null,null,false)", [w.atlas]));
    const id = made[0].id as string;
    await benEdits(id, 'Ben on the new page');
    await asApp(w.ana, (q) => q('select nyx.import_ledger_add($1,$2,$3,$4,$5)', [run, id, 'created', null, 2]));
    expect(await ledger(run)).toEqual([]);
    const u = await finishAndUndo(run);
    expect(u.status, u.text).toBe(200);
    expect(u.json.undo.archived).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'current', body: 'Ben on the new page', version: 2 });
  });
  it('the run\'s own write is still recorded; when someone edits after it, undo keeps the page ("edited")', async () => {
    await doImport({ 'NK/T.md': TEXT('TeamNK') }, `team:${w.atlas}`);
    const pg = (await db.admin.query("select id, version, source_id from nyx.pages where title = 'TeamNK' and team_id = $1", [w.atlas])).rows[0];
    const run = await claimedTeamRun('NK');
    const wrote = await asApp(w.ana, async (q) => {
      const r = await q("select * from nyx.import_shared_write('update','team',$1,$2,'TeamNK','o','{}','app write',null,'invented note','2002-02-02',null,null,null,null,$3,false)", [w.atlas, pg.source_id, pg.version]);
      await q('select nyx.import_ledger_add($1,$2,$3,$4,$5)', [run, pg.id, 'changed', pg.version, r[0].version]);
      return r[0].version as number;
    });
    expect(await ledger(run)).toEqual([{ page_id: pg.id, kind: 'changed', from_version: pg.version, to_version: wrote }]);
    await benEdits(pg.id, 'Ben later');
    const u = await finishAndUndo(run);
    expect(u.status, u.text).toBe(200);
    expect(u.json.undo.restored).toBe(0);
    expect(u.json.undo.kept_ids).toContain(pg.id);
    expect(await row(pg.id)).toMatchObject({ status: 'current', body: 'Ben later' });
  });
});

describe('N-b: a finished run is frozen for the app', () => {
  const refused = /a finished import cannot be changed|that change of state belongs to the core|permission denied/;
  it('a done run\'s place, team_id, summary, items, plan_at and expires_at cannot be changed, by UPDATE or ON CONFLICT DO UPDATE', async () => {
    const run = await doImport({ 'NB/A.md': TEXT('DoneNB') });
    const before = (await db.admin.query('select place, team_id, summary, items, plan_at, expires_at from nyx.imports where id = $1', [run])).rows[0];
    for (const set of ["place = 'team', team_id = $2", "team_id = $2", "summary = '{}'::jsonb", "items = '[]'::jsonb", 'plan_at = 1', "expires_at = now() + interval '9 days'"]) {
      await expect(asApp(w.ana, (q) => q(`update nyx.imports set ${set} where id = $1 and $2::uuid is not null`, [run, w.atlas])), set).rejects.toThrow(/a finished import cannot be changed/);
    }
    await expect(asApp(w.ana, (q) => q("insert into nyx.imports (id, user_id, place, state) values ($1, $2, 'mine', 'uploading') on conflict (id) do update set place = 'team', team_id = $3", [run, w.ana, w.atlas]))).rejects.toThrow(refused);
    expect((await db.admin.query('select place, team_id, summary, items, plan_at, expires_at from nyx.imports where id = $1', [run])).rows[0]).toEqual(before);
    // what the product does after done still works: the run reads back, and undo runs
    expect((await ana.get(`/api/imports/${run}`)).status).toBe(200);
    expect((await ana.post(`/api/imports/${run}/undo`, {})).status).toBe(200);
  });
  it('a cancelled run cannot be changed or moved back to previewed', async () => {
    const up = await uploadZip(ana, api, zipOf({ 'NB/C.md': TEXT('CancelNB') }));
    const run = up.json.import.id as string;
    expect((await ana.del(`/api/imports/${run}`)).status).toBe(200);
    await expect(asApp(w.ana, (q) => q("update nyx.imports set state = 'previewed' where id = $1", [run]))).rejects.toThrow(refused);
    await expect(asApp(w.ana, (q) => q("update nyx.imports set summary = '{}'::jsonb where id = $1", [run]))).rejects.toThrow(refused);
    expect((await db.admin.query('select state from nyx.imports where id = $1', [run])).rows[0].state).toBe('cancelled');
  });
  it('an expired run cannot be revived: neither its state nor its expires_at can change', async () => {
    const up = await uploadZip(ana, api, zipOf({ 'NB/E.md': TEXT('ExpireNB') }));
    const run = up.json.import.id as string;
    // the ordinary expiry: a previewed run past its time is expired by the sweep
    await asApp(w.ana, (q) => q("update nyx.imports set expires_at = now() - interval '1 minute' where id = $1", [run]));
    await asApp(w.ana, (q) => q('select * from nyx.import_sweep()'));
    expect((await db.admin.query('select state from nyx.imports where id = $1', [run])).rows[0].state).toBe('expired');
    await expect(asApp(w.ana, (q) => q("update nyx.imports set state = 'previewed', expires_at = now() + interval '1 day' where id = $1", [run]))).rejects.toThrow(refused);
    await expect(asApp(w.ana, (q) => q("update nyx.imports set expires_at = now() + interval '1 day' where id = $1", [run]))).rejects.toThrow(refused);
    expect((await asApp(w.ana, (q) => q('select * from nyx.import_commit_start($1)', [run]))).length).toBe(0);
    expect((await ana.post(`/api/imports/${run}/commit`, {})).status).toBe(409);
  });
  it('a previewed run can still be changed as the product does (the release path writes summary and items)', async () => {
    const up = await uploadZip(ana, api, zipOf({ 'NB/P.md': TEXT('PrevNB') }));
    const run = up.json.import.id as string;
    await asApp(w.ana, (q) => q('update nyx.imports set summary = summary, items = items where id = $1', [run]));
    expect((await ana.post(`/api/imports/${run}/commit`, {})).status).toBe(200);
  });
});
