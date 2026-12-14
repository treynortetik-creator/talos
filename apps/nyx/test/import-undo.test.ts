// Undo of a committed import (POST /api/imports/:id/undo, nyx_import_undo): what is archived, what is restored, what is kept, and the 24 hour window.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';
import { FakeClock } from '../src/clock.ts';

let db: TestDb; let w: World; let api: Api; let clock: FakeClock; let ana: Client; let ben: Client;
const DAY = 24 * 3600_000;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  clock = new FakeClock();
  api = await startApi(db, { clock, imports: { dir: scratch() } });
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });

const TEXT = (name: string, v = 1) => `# ${name}\nSecret-free text of ${name}, take ${v}. The cat sat on the mat ${v}.\n`;
/** Upload, commit, and give the run. */
async function doImport(c: Client, files: Record<string, string>, place?: string) {
  const up = await uploadZip(c, api, zipOf(files), place);
  expect(up.status).toBe(201);
  const cm = await c.post(`/api/imports/${up.json.import.id}/commit`, {});
  expect(cm.status).toBe(200); expect(cm.json.import.state).toBe('done');
  return cm.json.import as any;
}
const pageRow = async (source: string, owner = w.ana) => (await db.admin.query(
  "select id, title, body, status, deleted_at, version, aliases, one_line from nyx.pages where owner_user = $1 and source_kind = 'wiki' and source_id like $2", [owner, `%/${source}`])).rows[0];
const versions = async (id: string) => (await db.admin.query('select version, kind, via, snapshot->>\'body\' as body from nyx.page_versions where page_id = $1 order by version', [id])).rows;
const undo = (c: Client, id: string) => c.post(`/api/imports/${id}/undo`, {});

describe('pages the import created are archived', () => {
  it('archives each (deleted the Mine way), answers counts and ids only, and writes one audit row with counts', async () => {
    const run = await doImport(ana, { 'U1/Alpha.md': TEXT('Alpha'), 'U1/Beta.md': TEXT('Beta'), 'U1/Gamma.md': TEXT('Gamma') });
    expect(run.committed_at).toMatch(/Z$/);
    expect(Date.parse(run.undo_until) - Date.parse(run.committed_at)).toBe(DAY);
    const before = await pageRow('U1/Alpha.md');
    expect(before.status).toBe('current');
    const r = await undo(ana, run.id);
    expect(r.status).toBe(200);
    expect(r.json.undo).toEqual({ archived: 3, restored: 0, kept_edited: 0, kept_ids: [], kept: [] });
    expect(r.json.message).toBe('3 pages the import added were put away.');
    expect(r.json.import.id).toBe(run.id); expect(r.json.import.undo_until).toBeNull();
    expect(run.undone_at).toBeNull();
    expect(Date.parse(r.json.import.undone_at)).toBe(Math.floor(clock.now() / 1000) * 1000); // told apart from "the window passed" (undone_at stays null there)
    expect((await ana.get(`/api/imports/${run.id}`)).json.import.undone_at).toBe(r.json.import.undone_at);
    expect((await ana.get('/api/imports?state=done')).json.imports.find((i: any) => i.id === run.id).undone_at).toBe(r.json.import.undone_at);
    for (const n of ['Alpha', 'Beta', 'Gamma']) {
      const p = await pageRow(`U1/${n}.md`);
      expect(p.status).toBe('archived'); expect(p.deleted_at).not.toBeNull();
    }
    // no page text anywhere in the answer, and the audit row holds counts only
    expect(r.text).not.toContain('cat sat'); expect(r.text).not.toContain('Alpha');
    const audit = (await db.admin.query("select action, place, page_id, detail from nyx.audit_log where action = 'import_undo' and user_id = $1", [w.ana])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ place: 'mine', page_id: null, detail: { archived: 3, restored: 0, kept_edited: 0 } });
    expect(Object.keys(audit[0].detail).sort()).toEqual(['archived', 'import_id', 'kept_edited', 'place', 'restored', 'team_id']);
    // the person can bring a deleted page back the usual way
    expect((await ana.post(`/api/pages/${before.id}/restore`, undefined)).status).toBe(200);
  });
});

describe('pages the import changed get their earlier version back', () => {
  it('restores the exact previous text as a new version (kind restore, via import); the earlier run, now overtaken, keeps its pages', async () => {
    const run1 = await doImport(ana, { 'U2/Delta.md': TEXT('Delta', 1), 'U2/Eps.md': TEXT('Eps', 1) });
    const p0 = await pageRow('U2/Delta.md');
    const run2 = await doImport(ana, { 'U2/Delta.md': TEXT('Delta', 2), 'U2/Eps.md': TEXT('Eps', 2), 'U2/Zeta.md': TEXT('Zeta', 1) });
    expect(run2.result).toMatchObject({ created: 1, updated: 2 });
    const p1 = await pageRow('U2/Delta.md');
    expect(p1.body).toContain('take 2'); expect(p1.version).toBe(p0.version + 1);
    // the first run's pages were changed after it: nothing of it can be undone but its own untouched pages (none)
    const early = await undo(ana, run1.id);
    expect(early.status).toBe(200);
    expect(early.json.undo.archived).toBe(0); expect(early.json.undo.restored).toBe(0);
    expect(early.json.undo.kept_edited).toBe(2); expect(early.json.undo.kept_ids.sort()).toEqual([p0.id, (await pageRow('U2/Eps.md')).id].sort());
    expect(early.json.message).toBe('2 pages kept because they were edited after the import.');
    expect((await pageRow('U2/Delta.md')).body).toBe(p1.body);
    const r = await undo(ana, run2.id);
    expect(r.status).toBe(200);
    expect(r.json.undo).toEqual({ archived: 1, restored: 2, kept_edited: 0, kept_ids: [], kept: [] });
    const p2 = await pageRow('U2/Delta.md');
    expect(p2.body).toBe(p0.body); expect(p2.title).toBe(p0.title); expect(p2.status).toBe('current');
    expect(p2.version).toBe(p1.version + 1);
    const vs = await versions(p2.id);
    expect(vs.at(-1)).toMatchObject({ kind: 'restore', via: 'import' });
    expect(vs.map((v) => v.kind)).toEqual(['import', 'import', 'restore']);
    expect((await pageRow('U2/Zeta.md')).status).toBe('archived');
  });
});

describe('a clock that stepped back between two runs', () => {
  it('(a) between the runs: still restores the changed pages, the order is a sequence and not a time stamp', async () => {
    const run1 = await doImport(ana, { 'U2b/Pi.md': TEXT('Pi', 1), 'U2b/Rho.md': TEXT('Rho', 1) });
    const p0 = await pageRow('U2b/Pi.md');
    // the wall clock is stepped back after run 1: its versions now carry a time later than anything run 2 will stamp
    await db.admin.query("update nyx.page_versions set at = at + interval '1 hour' where page_id in (select id from nyx.pages where source_id like '%/U2b/%')");
    const run2 = await doImport(ana, { 'U2b/Pi.md': TEXT('Pi', 2), 'U2b/Rho.md': TEXT('Rho', 2) });
    expect(run2.result).toMatchObject({ created: 0, updated: 2 });
    expect((await pageRow('U2b/Pi.md')).body).toContain('take 2');
    const r = await undo(ana, run2.id);
    expect(r.status).toBe(200);
    expect(r.json.undo).toEqual({ archived: 0, restored: 2, kept_edited: 0, kept_ids: [], kept: [] });
    const p2 = await pageRow('U2b/Pi.md');
    expect(p2.body).toBe(p0.body);
    expect((await versions(p2.id)).map((v) => v.kind)).toEqual(['import', 'import', 'restore']);
    expect(run1.id).not.toBe(run2.id);
  });
});

describe('a clock that stepped back inside a run', () => {
  it('(b) after the commit began: every page the run wrote, created and changed, is still in the ledger and undone', async () => {
    await doImport(ana, { 'U2c/Sigma.md': TEXT('Sigma', 1) });
    const p0 = await pageRow('U2c/Sigma.md');
    // the clock stepped back after import_commit_start: the run's versions are stamped an hour before its committing_at (the trigger moves committing_at ahead)
    await db.admin.query(`create function nyx.t_step_back() returns trigger language plpgsql as $f$ begin
      if new.state = 'committing' and old.state = 'previewed' then new.committing_at := new.committing_at + interval '1 hour'; end if; return new; end $f$`);
    await db.admin.query('create trigger t_step_back before update on nyx.imports for each row execute function nyx.t_step_back()');
    let run2: any;
    try { run2 = await doImport(ana, { 'U2c/Sigma.md': TEXT('Sigma', 2), 'U2c/Tau.md': TEXT('Tau', 1) }); }
    finally { await db.admin.query('drop trigger t_step_back on nyx.imports'); await db.admin.query('drop function nyx.t_step_back()'); }
    expect(run2.result).toMatchObject({ created: 1, updated: 1 });
    const r = await undo(ana, run2.id);
    expect(r.status).toBe(200);
    expect(r.json.undo).toEqual({ archived: 1, restored: 1, kept_edited: 0, kept_ids: [], kept: [] });
    expect((await pageRow('U2c/Sigma.md')).body).toBe(p0.body);
    expect((await pageRow('U2c/Tau.md')).status).toBe('archived');
  });
});

describe('pages edited after the import are kept', () => {
  it('an edit, a check and a bring back each keep the page, which is counted and listed; the others are undone', async () => {
    const run1 = await doImport(ana, { 'U3/Eta.md': TEXT('Eta', 1), 'U3/Theta.md': TEXT('Theta', 1), 'U3/Iota.md': TEXT('Iota', 1), 'U3/Kappa.md': TEXT('Kappa', 1), 'U3/Lambda.md': TEXT('Lambda', 1) });
    const run2 = await doImport(ana, { 'U3/Kappa.md': TEXT('Kappa', 2) });
    expect(run2.result).toMatchObject({ updated: 1 });
    const [eta, theta, iota, kappa, lambda] = await Promise.all(['Eta', 'Theta', 'Iota', 'Kappa', 'Lambda'].map((n) => pageRow(`U3/${n}.md`)));
    // an edit in Nyx
    expect((await ana.put(`/api/pages/${eta.id}`, { base_version: eta.version, body: 'Edited by hand.' })).status).toBe(200);
    // a check ("still right"): no new version
    expect((await ana.post(`/api/pages/${theta.id}/checked`, { base_version: theta.version })).status).toBe(200);
    // a bring back of Kappa's first version over the import's second
    expect((await ana.post(`/api/pages/${kappa.id}/versions/1/bring-back`, { base_version: kappa.version })).status).toBe(200);
    const r = await undo(ana, run1.id);
    expect(r.status).toBe(200);
    expect(r.json.undo).toMatchObject({ archived: 2, restored: 0, kept_edited: 3 }); // Iota and Lambda, which nothing touched, are archived
    expect(r.json.undo.kept_ids.sort()).toEqual([eta.id, theta.id, kappa.id].sort());
    expect((await pageRow('U3/Eta.md')).body).toBe('Edited by hand.'); expect((await pageRow('U3/Eta.md')).status).toBe('current');
    expect((await pageRow('U3/Theta.md')).status).toBe('current');
    expect((await pageRow('U3/Iota.md')).status).toBe('archived');
    expect((await pageRow('U3/Lambda.md')).status).toBe('archived');
    expect(lambda.id).toBeTruthy();
  });
});

describe('the 24 hour window, on the fake clock', () => {
  it('undo_until and the 409 agree at both edges, and undo_until is null when undo is not allowed', async () => {
    const t0 = Date.now();
    clock.set(t0);
    const a = await doImport(ana, { 'W/One.md': TEXT('One') });
    const b = await doImport(ana, { 'W/Two.md': TEXT('Two') });
    const preview = (await uploadZip(ana, api, zipOf({ 'W/Three.md': TEXT('Three') }))).json.import;
    // not committed: no committed_at, no undo_until, undo says not_done
    expect(preview.committed_at).toBeNull(); expect(preview.undo_until).toBeNull();
    const nd = await undo(ana, preview.id);
    expect(nd.status).toBe(409); expect(nd.json.error.code).toBe('not_done');
    for (const run of [a, b]) {
      expect(Date.parse(run.undo_until)).toBe(Date.parse(run.committed_at) + DAY);
    }
    // one millisecond before the end: still allowed
    const until = Date.parse(a.undo_until);
    clock.set(until - 1);
    expect((await ana.get(`/api/imports/${a.id}`)).json.import.undo_until).toBe(a.undo_until);
    expect((await ana.get('/api/imports?state=done')).json.imports.find((i: any) => i.id === a.id).undo_until).toBe(a.undo_until);
    const ok = await undo(ana, a.id);
    expect(ok.status).toBe(200);
    // exactly at the end: closed, in the run and in the answer
    clock.set(Date.parse(b.undo_until));
    expect((await ana.get(`/api/imports/${b.id}`)).json.import.undo_until).toBeNull();
    expect((await ana.get(`/api/imports/${b.id}`)).json.import.committed_at).toBe(b.committed_at);
    const late = await undo(ana, b.id);
    expect(late.status).toBe(409); expect(late.json.error.code).toBe('too_late');
    clock.set(Date.parse(b.undo_until) + 1000);
    expect((await undo(ana, b.id)).json.error.code).toBe('too_late');
    expect((await pageRow('W/Two.md')).status).toBe('current');
    expect((await ana.get(`/api/imports/${b.id}`)).json.import.undone_at).toBeNull(); // the window passed, nothing was undone
    clock.set(t0);
  });
  it('after an undo the run says no more undo, and a second undo is 200 with already_undone: true and the stored result, changing nothing', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'W2/Mu.md': TEXT('Mu') });
    expect((await undo(ana, run.id)).status).toBe(200);
    const p = await pageRow('W2/Mu.md'); const before = await versions(p.id);
    const first = (await ana.get(`/api/imports/${run.id}`)).json.import;
    const again = await undo(ana, run.id);
    expect(again.status).toBe(200); expect(again.json.already_undone).toBe(true);
    expect(again.json.undo).toEqual({ archived: 1, restored: 0, kept_edited: 0, kept_ids: [], kept: [] });
    expect(again.json.import.undone_at).toBe(first.undone_at);
    expect((await ana.get(`/api/imports/${run.id}`)).json.import.undo_until).toBeNull();
    expect(await versions(p.id)).toEqual(before);
    expect((await db.admin.query("select count(*)::int as n from nyx.audit_log where action = 'import_undo'")).rows[0].n).toBeGreaterThan(0);
  });
});

describe('who may undo', () => {
  it('only the person who started the import (anyone else gets 404, and nothing changes); signed-out is refused', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'O/Nu.md': TEXT('Nu') });
    expect((await undo(ben, run.id)).status).toBe(404);
    expect((await ben.get(`/api/imports/${run.id}`)).status).toBe(404);
    expect((await pageRow('O/Nu.md')).status).toBe('current');
    expect((await new Client(api).post(`/api/imports/${run.id}/undo`, {})).status).toBe(401);
    expect((await ana.req('POST', `/api/imports/${run.id}/undo`, {}, { origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await undo(ana, 'not-a-uuid')).status).toBe(404);
    expect((await undo(ana, run.id)).status).toBe(200);
  });
});

describe('a shared place', () => {
  it('is undone by the importing curator only; pages are archived (not deleted); losing the curator role refuses with 403', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'S/Xi.md': TEXT('Xi'), 'S/Omicron.md': TEXT('Omicron') }, `team:${w.atlas}`);
    expect(run.place).toMatchObject({ kind: 'team', id: w.atlas });
    await db.admin.query('update nyx.team_members set curator = true where team_id = $1 and user_id = $2', [w.atlas, w.ben]); // ben is a curator too now
    expect((await undo(ben, run.id)).status).toBe(404);
    const shared = async () => (await db.admin.query("select title, status, deleted_at from nyx.pages where place = 'team' and team_id = $1 and source_kind = 'wiki' order by title", [w.atlas])).rows;
    expect((await shared()).map((p) => p.status)).toEqual(['current', 'current']);
    const r = await undo(ana, run.id);
    expect(r.status).toBe(200); expect(r.json.undo).toMatchObject({ archived: 2, restored: 0, kept_edited: 0 });
    for (const p of await shared()) { expect(p.status).toBe('archived'); expect(p.deleted_at).toBeNull(); }
    // a second import: ana is no longer a curator when she asks
    const run2 = await doImport(ana, { 'S/Pi.md': TEXT('Pi') }, `team:${w.atlas}`);
    await db.admin.query('update nyx.team_members set curator = false where team_id = $1 and user_id = $2', [w.atlas, w.ana]);
    const no = await undo(ana, run2.id);
    expect(no.status).toBe(403); expect(no.json.error.code).toBe('not_yours');
    expect((await db.admin.query("select status from nyx.pages where title = 'Pi' and team_id = $1", [w.atlas])).rows[0].status).toBe('current');
    await db.admin.query('update nyx.team_members set curator = true where team_id = $1 and user_id = $2', [w.atlas, w.ana]);
    expect((await undo(ana, run2.id)).status).toBe(200);
  });
  it('a shared page changed by a suggestion that was merged is kept', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'S2/Rho.md': TEXT('Rho'), 'S2/Sigma.md': TEXT('Sigma') }, `team:${w.atlas}`);
    const rho = (await db.admin.query("select id, version from nyx.pages where title = 'Rho' and team_id = $1", [w.atlas])).rows[0];
    const sg = (await db.admin.query("select id, version from nyx.pages where title = 'Sigma' and team_id = $1", [w.atlas])).rows[0];
    // ben (a curator now) suggests a change, which ana approves: the page moves on
    const p = await ben.post('/api/proposals', { page_id: rho.id, base_version: rho.version, changes: { body: 'Merged suggestion text.' }, reason: 'r', source: { text: 'a note', date: '2002-02-02' } });
    expect(p.status, p.text).toBe(201);
    const d = await ana.post(`/api/proposals/${p.json.proposal.id}/decide`, { decision: 'approve', revision: p.json.proposal.revision ?? 1 });
    expect(d.status, d.text).toBe(200);
    const r = await undo(ana, run.id);
    expect(r.status).toBe(200);
    expect(r.json.undo).toMatchObject({ archived: 1, kept_edited: 1, kept_ids: [rho.id] });
    expect((await db.admin.query('select status from nyx.pages where id = $1', [sg.id])).rows[0].status).toBe('archived');
    expect((await db.admin.query('select status, body from nyx.pages where id = $1', [rho.id])).rows[0]).toMatchObject({ status: 'current', body: 'Merged suggestion text.' });
  });
});

describe('the ledger cannot be forged', () => {
  it('a row the History does not back is not recorded, and nobody but the functions can read or write the table', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'F/Tau.md': TEXT('Tau') });
    const tau = await pageRow('F/Tau.md');
    const own = (await ana.post('/api/pages', { title: 'Written by hand', one_line: 'x', body: 'by hand', aliases: [] })).json; // a page that is no import's
    const ownId = own.page?.id ?? own.id;
    expect(ownId).toBeTruthy();
    await db.admin.query("update nyx.imports set state = 'committing' where id = $1", [run.id]); // even while it is being committed, only what History shows is taken
    const c = await db.app.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('nyx.user_id', $1, true)", [w.ana]);
      await c.query('select nyx.import_ledger_add($1, $2, $3, $4, $5)', [run.id, tau.id, 'changed', 1, 1]); // no import version after version 1
      await c.query('select nyx.import_ledger_add($1, $2, $3, $4, $5)', [run.id, ownId, 'created', null, 1]); // a page written by hand
      await c.query('commit');
    } finally { c.release(); }
    await db.admin.query("update nyx.imports set state = 'done' where id = $1", [run.id]);
    const rows = (await db.admin.query('select page_id, kind from nyx.import_pages where import_id = $1', [run.id])).rows;
    expect(rows).toEqual([{ page_id: tau.id, kind: 'created' }]); // only the real one from the commit
    const direct = new pg.Client({ connectionString: db.appUrl }); await direct.connect();
    try {
      await expect(direct.query('select * from nyx.import_pages')).rejects.toThrow(/permission denied/);
      await expect(direct.query('insert into nyx.import_pages (import_id, page_id, kind, to_version) values ($1, $2, $3, 1)', [run.id, ownId, 'created'])).rejects.toThrow(/permission denied/);
    } finally { await direct.end(); }
  });
});

describe('two connections: an undo and a bring back on the same page', () => {
  it('the undo waits for the bring back and then keeps the page; no deadlock', async () => {
    clock.set(Date.now());
    const run1 = await doImport(ana, { 'C/Upsilon.md': TEXT('Upsilon', 1), 'C/Phi.md': TEXT('Phi', 1) });
    const run2 = await doImport(ana, { 'C/Upsilon.md': TEXT('Upsilon', 2), 'C/Phi.md': TEXT('Phi', 2) });
    void run1;
    const ups = await pageRow('C/Upsilon.md');
    const c = await db.app.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('nyx.user_id', $1, true)", [w.ana]);
      await c.query('select nyx.bring_back_version($1, 1, $2, current_date)', [ups.id, ups.version]); // holds Upsilon's row lock, uncommitted
      let settled = false;
      const pending = undo(ana, run2.id).then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 500));
      expect(settled).toBe(false); // waiting on the page lock
      await c.query('commit');
      const r = await pending;
      expect(r.status).toBe(200);
      expect(r.json.undo).toMatchObject({ archived: 0, restored: 1, kept_edited: 1, kept_ids: [ups.id] });
    } finally { c.release(); }
    expect((await pageRow('C/Upsilon.md')).version).toBe(ups.version + 1); // the bring back stands
    expect((await pageRow('C/Phi.md')).body).toContain('take 1');
  });
});

describe('through Claude (MCP)', () => {
  it('nyx_import_undo takes a commit back and speaks in words and counts', async () => {
    clock.set(Date.now());
    const run = await doImport(ana, { 'M/Chi.md': TEXT('Chi') });
    const token = (await (await fetch(`${api.base}/dev/token?user=ana`)).json()).token as string;
    const mc = new McpClient({ name: 't', version: '0' });
    await mc.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r: any = await mc.callTool({ name: 'nyx_import_undo', arguments: { import_id: run.id } });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text.split('\n')[0]).toBe('Undone: put away 1 added page.'); // the part that is 0 is left out
      expect(r.content[0].text).not.toContain('Chi');
      const again: any = await mc.callTool({ name: 'nyx_import_undo', arguments: { import_id: run.id } });
      expect(again.isError).toBeFalsy(); expect(again.content[0].text).toContain('already been undone');
      expect(r.content[0].text).toContain('importing the folder again brings them back');
      expect(r.content[0].text).not.toContain('Deleted');
    } finally { await mc.close(); }
    expect((await pageRow('M/Chi.md')).status).toBe('archived');
  });
  it('nyx_import_undo counts the pages the import changed apart from the ones it added (run sheet row 18)', async () => {
    clock.set(Date.now());
    await doImport(ana, { 'M2/Psi.md': TEXT('Psi', 1) });
    const run = await doImport(ana, { 'M2/Psi.md': TEXT('Psi', 2), 'M2/Omega.md': TEXT('Omega', 1) });
    expect(run.result).toMatchObject({ created: 1, updated: 1 });
    const token = (await (await fetch(`${api.base}/dev/token?user=ana`)).json()).token as string;
    const mc = new McpClient({ name: 't', version: '0' });
    await mc.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r: any = await mc.callTool({ name: 'nyx_import_undo', arguments: { import_id: run.id } });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text.split('\n')[0]).toBe('Undone: put away 1 added page and put back 1 changed page to how it was.');
      const again: any = await mc.callTool({ name: 'nyx_import_undo', arguments: { import_id: run.id } });
      expect(again.content[0].text.split('\n')[0]).toBe('That import has already been undone: put away 1 added page and put back 1 changed page to how it was.');
    } finally { await mc.close(); }
    expect((await pageRow('M2/Psi.md')).body).toContain('take 1');
    expect((await pageRow('M2/Omega.md')).status).toBe('archived');
  });
  it('nyx_import_undo leaves out a count that is 0 and says the kept pages once', async () => {
    clock.set(Date.now());
    await doImport(ana, { 'M3/Rho.md': TEXT('Rho', 1), 'M3/Sigma.md': TEXT('Sigma', 1) });
    const run = await doImport(ana, { 'M3/Rho.md': TEXT('Rho', 2), 'M3/Sigma.md': TEXT('Sigma', 2) });
    expect(run.result).toMatchObject({ created: 0, updated: 2 });
    const sigma = await pageRow('M3/Sigma.md');
    expect((await ana.put(`/api/pages/${sigma.id}`, { base_version: sigma.version, body: 'Edited by hand.' })).status).toBe(200);
    const token = (await (await fetch(`${api.base}/dev/token?user=ana`)).json()).token as string;
    const mc = new McpClient({ name: 't', version: '0' });
    await mc.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r: any = await mc.callTool({ name: 'nyx_import_undo', arguments: { import_id: run.id } });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toBe('Undone: put back 1 changed page to how it was. 1 page was edited after the import and is left exactly as it is.');
    } finally { await mc.close(); }
    expect((await pageRow('M3/Sigma.md')).body).toBe('Edited by hand.');
    expect((await pageRow('M3/Rho.md')).body).toContain('take 1');
  });
});
