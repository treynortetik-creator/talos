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
});
