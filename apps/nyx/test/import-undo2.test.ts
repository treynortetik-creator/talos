// Undo, second round (Tier 1 review): batches that can be resumed, a superseded changed page, a ledger tied to the exact write, deadlock retries,
// re-importing after an undo, the audit row, and the smaller points.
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
  api = await startApi(db, { clock, imports: { dir: scratch(), undoBatch: 3, onUndoBatch: (i) => hook.fn?.(i) } });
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
const row = async (id: string) => (await db.admin.query('select id, title, body, status, deleted_at, version, aliases, checked_date, review_by from nyx.pages where id = $1', [id])).rows[0];
const bySource = async (src: string, owner = w.ana) => (await db.admin.query(
  "select id, title, body, status, deleted_at, version, aliases from nyx.pages where owner_user = $1 and source_kind = 'wiki' and source_id like $2 order by id", [owner, `%/${src}`])).rows[0];
const teamPage = async (title: string) => (await db.admin.query("select id, title, body, status, deleted_at, version from nyx.pages where title = $1 and team_id = $2", [title, w.atlas])).rows[0];
const versions = async (id: string) => (await db.admin.query('select version, kind, via, brought_back_from from nyx.page_versions where page_id = $1 order by version', [id])).rows;
const undo = (c: Client, id: string) => c.post(`/api/imports/${id}/undo`, {});

describe('B1 undo in batches, resumable', () => {
  it('a batch of 3 pages at a time ends the same as one go; a stop between batches and a retry give the same end state, no page redone', async () => {
    const files: Record<string, string> = {}; for (let i = 0; i < 10; i++) files[`B1/P${i}.md`] = TEXT(`Pee${i}`, 1);
    await doImport(ana, files);
    const before = await Promise.all(Array.from({ length: 10 }, async (_, i) => (await bySource(`B1/P${i}.md`))));
    const files2: Record<string, string> = {}; for (let i = 0; i < 10; i++) files2[`B1/P${i}.md`] = TEXT(`Pee${i}`, 2);
    const run2 = await doImport(ana, files2);
    expect(run2.result.updated).toBe(10);
    let batches = 0;
    hook.fn = (i) => { batches = i.batch; if (i.batch === 2) { hook.fn = undefined; return 'die'; } };
    const stopped = await undo(ana, run2.id);
    expect(stopped.status).toBe(503);
    const mid = (await ana.get(`/api/imports/${run2.id}`)).json.import;
    expect(mid.undone_at).toBeNull(); expect(mid.state).toBe('done');
    const halfRestored = (await db.admin.query("select count(*)::int n from nyx.page_versions where kind = 'restore' and page_id = any($1)", [before.map((p) => p.id)])).rows[0].n;
    expect(halfRestored).toBe(3); // one batch is done and stays done
    expect(batches).toBe(2);
    const done = await undo(ana, run2.id);
    expect(done.status).toBe(200);
    expect(done.json.undo).toMatchObject({ archived: 0, restored: 10, kept_edited: 0 });
    for (const b of before) {
      const p = await row(b.id);
      expect(p.body).toBe(b.body); expect(p.status).toBe('current');
      expect((await versions(b.id)).filter((v) => v.kind === 'restore')).toHaveLength(1); // never redone
    }
    expect((await db.admin.query("select count(*)::int n from nyx.audit_log where action = 'import_undo' and detail->>'import_id' = $1", [run2.id])).rows[0].n).toBe(1);
  });
});

describe('B2 a changed page the import also archived is brought back and made current', () => {
  it('Mine and a team', async () => {
    for (const place of ['mine', 'team']) {
      const pl = place === 'mine' ? undefined : `team:${w.atlas}`;
      const name = `Old${place}`;
      await doImport(ana, { [`B2${place}/${name}.md`]: TEXT(name, 1) }, pl);
      const p0 = place === 'mine' ? await bySource(`B2${place}/${name}.md`) : await teamPage(name);
      const run2 = await doImport(ana, { [`B2${place}/${name}.md`]: `---\nstatus: superseded\n---\n# ${name}\nInvented text of ${name}, take 2.\n` }, pl);
      expect((await row(p0.id)).status).toBe('archived');
      const r = await undo(ana, run2.id);
      expect(r.status).toBe(200);
      expect(r.json.undo).toMatchObject({ archived: 0, restored: 1, kept_edited: 0 });
      expect(r.json.message).not.toContain('Nothing needed');
      const p2 = await row(p0.id);
      expect(p2.status).toBe('current'); expect(p2.deleted_at).toBeNull(); expect(p2.body).toBe(p0.body);
    }
  });
});

describe('S3 importing the folder again brings undone pages back', () => {
  for (const place of ['mine', 'team']) it(`${place}: unarchived with the new text, a new version of kind import; pages archived any other way stay archived`, async () => {
    const pl = place === 'mine' ? undefined : `team:${w.atlas}`;
    const f = (v: number) => ({ [`S3${place}/One.md`]: TEXT(`One${place}`, v), [`S3${place}/Two.md`]: TEXT(`Two${place}`, v), [`S3${place}/Three.md`]: TEXT(`Three${place}`, v) });
    const run = await doImport(ana, f(1), pl);
    const get = (n: string) => (place === 'mine' ? bySource(`S3${place}/${n}.md`) : teamPage(`${n}${place}`));
    const [one, two, three] = [await get('One'), await get('Two'), await get('Three')];
    // Three is put away by hand before the undo (mine only: shared pages have no delete); it is then left alone by the undo
    if (place === 'mine') expect((await ana.req('DELETE', `/api/pages/${three.id}?base_version=${three.version}`)).status).toBe(200);
    expect((await undo(ana, run.id)).status).toBe(200);
    expect((await row(one.id)).status).toBe('archived');
    const up = (await uploadZip(ana, api, zipOf(f(2)), pl)).json.import;
    expect(up.counts).toMatchObject({ changed: place === 'mine' ? 2 : 3, skipped: place === 'mine' ? 1 : 0 });
    const cm = (await ana.post(`/api/imports/${up.id}/commit`, {})).json.import;
    expect(cm.result).toMatchObject({ updated: place === 'mine' ? 2 : 3, archived_left_alone: place === 'mine' ? 1 : 0 });
    for (const p of [one, two]) {
      const n = await row(p.id);
      expect(n.status).toBe('current'); expect(n.deleted_at).toBeNull(); expect(n.body).toContain('take 2');
      const vs = await versions(p.id);
      expect(vs.at(-1)).toMatchObject({ kind: 'import', via: 'import' });
    }
    if (place === 'mine') expect((await row(three.id)).status).toBe('archived'); // deleted by hand: stays
    // the revived pages can be undone again (put away once more)
    expect((await undo(ana, up.id)).json.undo).toMatchObject({ archived: place === 'mine' ? 2 : 3, restored: 0 });
  });
  it('a page put away by an undo and then restored and deleted by hand is no longer the undo\'s: it stays archived', async () => {
    const run = await doImport(ana, { 'S3h/H.md': TEXT('HandS3') });
    const p = await bySource('S3h/H.md');
    expect((await undo(ana, run.id)).status).toBe(200);
    expect((await ana.post(`/api/pages/${p.id}/restore`, undefined)).status).toBe(200);
    const v = (await row(p.id)).version;
    expect((await ana.req('DELETE', `/api/pages/${p.id}?base_version=${v}`)).status).toBe(200);
    const up = (await uploadZip(ana, api, zipOf({ 'S3h/H.md': TEXT('HandS3', 2) }))).json.import;
    expect(up.counts).toMatchObject({ changed: 0, skipped: 1 });
  });
});

describe('the smaller points', () => {
  it('N8: a page that is no longer in the run\'s place is kept, with a reason, and counted', async () => {
    const run = await doImport(ana, { 'N8/M.md': TEXT('Moved'), 'N8/Z.md': TEXT('Zed') }, `team:${w.atlas}`);
    const other = (await db.admin.query("insert into nyx.teams (name) values ('Elsewhere8') returning id")).rows[0].id;
    await db.admin.query("update nyx.pages set team_id = $2 where title = 'Moved' and team_id = $1", [w.atlas, other]);
    const r = await undo(ana, run.id);
    expect(r.json.undo).toMatchObject({ archived: 1, kept_edited: 1 });
    expect(r.json.undo.kept).toEqual([{ id: r.json.undo.kept_ids[0], reason: 'place_changed' }]);
  });
});
