// The app cannot write the columns the undo guards rest on; undo progress is on the run; the list filters by state in SQL before its cap.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';
import { FakeClock } from '../src/clock.ts';

let db: TestDb; let w: World; let api: Api; let clock: FakeClock; let ana: Client; let ben: Client;
const hook: { fn?: (i: { importId: string; batch: number; attempt: number }) => 'die' | void } = {};
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  clock = new FakeClock();
  api = await startApi(db, { clock, imports: { dir: scratch(), undoBatch: 1, onUndoBatch: (i) => hook.fn?.(i) } });
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const TEXT = (name: string, v = 1) => `# ${name}\nInvented text of ${name}, take ${v}.\n`;
async function doImport(c: Client, files: Record<string, string>, place?: string) {
  const up = await uploadZip(c, api, zipOf(files), place);
  expect(up.status, up.text).toBe(201);
  const cm = await c.post(`/api/imports/${up.json.import.id}/commit`, {});
  expect(cm.status, cm.text).toBe(200);
  return cm.json.import as any;
}
async function asApp<T>(user: string, fn: (q: (s: string, p?: unknown[]) => Promise<any[]>) => Promise<T>): Promise<T> {
  const c = await db.app.connect();
  try {
    await c.query('begin'); await c.query("select set_config('nyx.user_id', $1, true)", [user]);
    const out = await fn(async (s, p) => (await c.query(s, p)).rows);
    await c.query('commit'); return out;
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}
const undo = (c: Client, id: string) => c.post(`/api/imports/${id}/undo`, {});
const row = async (id: string) => (await db.admin.query('select id, title, body, status, version from nyx.pages where id = $1', [id])).rows[0];

describe('F1 the app cannot write the guard columns of nyx.imports', () => {
  it('committing_at, committed_at, undo_started_at, undone_at, undo_cursor, undo_progress, undo_result and user_id are refused', async () => {
    const run = await doImport(ana, { 'G/A.md': TEXT('Aa') });
    for (const set of ["committing_at = '2000-01-01'", "committed_at = now()", "undo_started_at = now()", "undone_at = now()", "undo_cursor = gen_random_uuid()", "undo_progress = '{}'::jsonb", "undo_result = '{}'::jsonb", `user_id = '${w.ben}'`]) {
      await expect(asApp(w.ana, (q) => q(`update nyx.imports set ${set} where id = $1`, [run.id])), set).rejects.toThrow(/permission denied/);
    }
  });
  it('the reviewer\'s two attacks fail: a year-2000 committing_at with a forged ledger row, and undo_started_at on an old run', async () => {
    await doImport(ana, { 'G/Shared.md': TEXT('SharedG') }, `team:${w.atlas}`);
    const pg = (await db.admin.query("select id from nyx.pages where title = 'SharedG' and team_id = $1", [w.atlas])).rows[0];
    for (const b of ['Ben edit one', 'Ben edit two']) {
      const c = await db.admin.connect();
      try { await c.query('begin'); await c.query("select set_config('nyx.user_id', $1, true)", [w.ben]); await c.query('update nyx.pages set body = $2 where id = $1', [pg.id, b]); await c.query('commit'); } finally { c.release(); }
    }
    const run2 = (await uploadZip(ana, api, zipOf({ 'G/Other.md': TEXT('OtherG') }), `team:${w.atlas}`)).json.import;
    await expect(asApp(w.ana, async (q) => {
      await q("update nyx.imports set state = 'committing', committing_at = '2000-01-01' where id = $1", [run2.id]);
      await q('select nyx.import_ledger_add($1, $2, $3, $4, $5)', [run2.id, pg.id, 'created', null, 3]);
    })).rejects.toThrow(/permission denied/);
    expect((await db.admin.query('select 1 from nyx.import_pages where import_id = $1', [run2.id])).rows).toEqual([]);
    expect((await row(pg.id)).body).toBe('Ben edit two');
    // an old run: window bypass
    clock.set(Date.now());
    const old = await doImport(ana, { 'G/Old.md': TEXT('OldG') });
    clock.set(Date.now() + 3 * 24 * 3600_000);
    expect((await undo(ana, old.id)).status).toBe(409);
    await expect(asApp(w.ana, (q) => q('update nyx.imports set undo_started_at = now() where id = $1', [old.id]))).rejects.toThrow(/permission denied/);
    expect((await undo(ana, old.id)).status).toBe(409);
    clock.set(Date.now());
  });
  it('the commit definers act only for the run\'s owner, and only from the right state', async () => {
    const run = (await uploadZip(ana, api, zipOf({ 'G/D.md': TEXT('Dd') }))).json.import;
    expect(await asApp(w.ben, (q) => q('select * from nyx.import_commit_start($1)', [run.id]))).toEqual([]);
    expect((await db.admin.query('select state from nyx.imports where id = $1', [run.id])).rows[0].state).toBe('previewed');
    expect(await asApp(w.ana, (q) => q('select nyx.import_commit_finish($1, $2::jsonb) as ok', [run.id, '{}']))).toEqual([{ ok: false }]); // not committing
    expect((await db.admin.query('select state, result from nyx.imports where id = $1', [run.id])).rows[0]).toMatchObject({ state: 'previewed', result: null });
    await ana.del(`/api/imports/${run.id}`);
  });
});
