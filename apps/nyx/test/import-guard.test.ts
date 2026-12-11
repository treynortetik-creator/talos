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
  it('the state cannot be moved into or out of committing or done by the app', async () => {
    const run = (await uploadZip(ana, api, zipOf({ 'G/B.md': TEXT('Bb') }))).json.import;
    await expect(asApp(w.ana, (q) => q("update nyx.imports set state = 'committing' where id = $1", [run.id]))).rejects.toThrow();
    await expect(asApp(w.ana, (q) => q("update nyx.imports set state = 'done' where id = $1", [run.id]))).rejects.toThrow();
    const done = await doImport(ana, { 'G/C.md': TEXT('Cc') });
    await expect(asApp(w.ana, (q) => q("update nyx.imports set state = 'previewed' where id = $1", [done.id]))).rejects.toThrow();
    expect((await ana.del(`/api/imports/${run.id}`)).status).toBe(200); // the ordinary cancel still works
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

describe('F2 undo progress is on the run', () => {
  it('a started, unfinished undo shows done/total, has no undo_until, and the owner can finish it after the 24 hours; a new undo cannot start then', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'F2/A.md': TEXT('Aa2'), 'F2/B.md': TEXT('Bb2'), 'F2/C.md': TEXT('Cc2') });
    expect(run.undo).toBeNull();
    hook.fn = (i) => { if (i.batch === 3) { hook.fn = undefined; return 'die'; } };
    expect((await undo(ana, run.id)).status).toBe(503);
    const mid = (await ana.get(`/api/imports/${run.id}`)).json.import;
    expect(mid.undo).toMatchObject({ done: 2, total: 3, finished: false });
    expect(Date.parse(mid.undo.started_at)).toBe(Math.floor(clock.now() / 1000) * 1000);
    expect(mid.undo_until).toBeNull(); expect(mid.undone_at).toBeNull();
    clock.set(clock.now() + 3 * 24 * 3600_000);
    const later = (await ana.get(`/api/imports/${run.id}`)).json.import;
    expect(later.undo.finished).toBe(false); expect(later.undo_until).toBeNull();
    const fin = await undo(ana, run.id);
    expect(fin.status).toBe(200); expect(fin.json.undo.archived).toBe(3);
    const end = (await ana.get(`/api/imports/${run.id}`)).json.import;
    expect(end.undo).toMatchObject({ done: 3, total: 3, finished: true }); expect(end.undone_at).not.toBeNull(); expect(end.undo_until).toBeNull();
    // another run, never started, three days old: a new undo cannot start
    clock.set(Date.now());
    const old = await doImport(ana, { 'F2/D.md': TEXT('Dd2') });
    clock.set(Date.now() + 3 * 24 * 3600_000);
    expect((await undo(ana, old.id)).status).toBe(409);
    expect((await ana.get(`/api/imports/${old.id}`)).json.import.undo).toBeNull();
    clock.set(Date.now());
  });
});

describe('N5 the list filters by state before its cap', () => {
  it('an old previewed run is found among more than 200 newer done runs', async () => {
    await db.admin.query("delete from nyx.imports where user_id = $1", [w.ben]);
    await db.admin.query("insert into nyx.imports (user_id, place, state, created_at, summary) values ($1, 'mine', 'previewed', now() - interval '2 days', '{}')", [w.ben]);
    for (let i = 0; i < 1; i++) await db.admin.query("insert into nyx.imports (user_id, place, state, created_at, summary) select $1, 'mine', 'done', now() - make_interval(secs => g), '{}' from generate_series(1, 230) g", [w.ben]);
    const r = (await ben.get('/api/imports?state=previewed')).json.imports;
    expect(r).toHaveLength(1); expect(r[0].state).toBe('previewed');
    expect((await ben.get('/api/imports')).json.imports).toHaveLength(20);
    await db.admin.query("delete from nyx.imports where user_id = $1", [w.ben]);
  });
});

describe('G1 the app cannot insert a run that skips the guards', () => {
  const refused = async (sql: string, params: unknown[]) => {
    let msg = '';
    try { await asApp(w.ana, (q) => q(sql, params)); } catch (e) { msg = (e as Error).message; }
    return msg;
  };
  it('an insert with state committing and an old committing_at is refused', async () => {
    expect(await refused("insert into nyx.imports (user_id, place, state, committing_at, summary) values ($1, 'mine', 'committing', '2000-01-01', '{}')", [w.ana])).toMatch(/permission denied|starts as uploading/);
    expect(await refused("insert into nyx.imports (user_id, place, state) values ($1, 'mine', 'committing')", [w.ana])).toMatch(/starts as uploading/);
    expect(await refused("insert into nyx.imports (user_id, place, state) values ($1, 'mine', 'done')", [w.ana])).toMatch(/starts as uploading/);
  });
  it('an insert of a done run that is 3 days old with undo_started_at set is refused', async () => {
    expect(await refused("insert into nyx.imports (user_id, place, state, committed_at, undo_started_at, summary) values ($1, 'mine', 'done', now() - interval '3 days', now(), '{}')", [w.ana])).toMatch(/permission denied|starts as uploading/);
    expect(await refused("insert into nyx.imports (user_id, place, state, result) values ($1, 'mine', 'uploading', '{}')", [w.ana])).toMatch(/permission denied|starts as uploading/);
  });
  it('the reviewer attack end to end leaves the other person page alone', async () => {
    const run = await doImport(ana, { 'G1/S.md': TEXT('SharedG1') }, `team:${w.atlas}`);
    const pg = (await db.admin.query("select id from nyx.pages where title = 'SharedG1' and team_id = $1", [w.atlas])).rows[0];
    const before = await row(pg.id);
    let step = 'insert';
    try {
      await asApp(w.ana, async (q) => {
        const r = await q("insert into nyx.imports (user_id, place, team_id, state, committing_at, summary) values ($1, 'team', $2, 'committing', '2000-01-01', '{}') returning id", [w.ana, w.atlas]);
        step = 'ledger';
        await q('select nyx.import_ledger_add($1, $2, $3, $4, $5)', [r[0].id, pg.id, 'created', null, before.version]);
      });
    } catch { /* refused at the insert */ }
    expect(step).toBe('insert');
    expect(await row(pg.id)).toEqual(before);
    expect(run.state).toBe('done');
  });
  it('the ordinary upload still inserts', async () => {
    const up = await uploadZip(ana, api, zipOf({ 'G1/Ok.md': TEXT('OkG1') }));
    expect(up.status, up.text).toBe(201);
  });
});
