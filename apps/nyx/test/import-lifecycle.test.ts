// The one-time upload address, expiry and cleanup of staged files, and a commit that is stopped halfway.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, rawExchange, scratch, uploadZip, zipOf } from './import-helpers.ts';
import { multipart } from './zipmaker.ts';
import { ImportService, parsePlace } from '../src/imports.ts';

let db: TestDb; let w: World; let api: Api; let dir: string; let ana: Client; let ben: Client;
const logs: Record<string, unknown>[] = [];
const errors: string[] = [];
let fake = Date.now();
const clock = { now: () => fake };
const origErr = console.error;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  dir = scratch();
  api = await startApi(db, { imports: { dir, sweepGraceMs: 0 }, log: (l) => logs.push(l), clock });
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
});
afterAll(async () => { console.error = origErr; await api.close(); cleanScratch(); await db.drop(); });
afterEach(async () => {
  fake += 61_000; // a new minute for the wrong-guess counter
  for (const u of [w.ana, w.ben]) for (const r of (await db.admin.query("select id from nyx.imports where user_id = $1 and state = 'previewed'", [u])).rows) await (u === w.ana ? ana : ben).del(`/api/imports/${r.id}`);
});
const svc = () => api.srv.imports;
const ZIP = zipOf({ 'Tok one.md': '# Tok one\nhello\n', 'Tok two.md': '# Tok two\n' });
const tokUpload = async (token: string, body: Buffer = ZIP, extra: { name: string; data: string }[] = []) => {
  const m = multipart([...extra, { name: 'zip', filename: 'n.zip', data: body }]);
  const r = await fetch(`${api.base}/upload/import/${token}`, { method: 'POST', headers: { 'content-type': m.type }, body: new Uint8Array(m.body) });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text };
};
const mine = parsePlace('mine');

describe('the one-time upload token', () => {
  it('uploads once: the answer is { import_id }, a second use is refused, and the import belongs to the person it was made for', async () => {
    const t = await svc().createToken(w.ana, mine);
    const r = await tokUpload(t.token);
    expect(r.status).toBe(201);
    expect(Object.keys(r.json)).toEqual(['import_id']);
    const imp = (await ana.get(`/api/imports/${r.json.import_id}`)).json.import;
    expect(imp).toMatchObject({ state: 'previewed', place: { kind: 'mine' }, counts: { files: 2, new: 2 } });
    expect((await ben.get(`/api/imports/${r.json.import_id}`)).status).toBe(404); // bound to the person
    const again = await tokUpload(t.token);
    expect(again.status).toBe(403); expect(again.json.error.code).toBe('bad_token');
  });
  it('a wrong secret, a made-up id, and malformed tokens all get the same refusal, and a wrong guess does not use the token up', async () => {
    const t = await svc().createToken(w.ana, mine);
    const [id, secret] = t.token.split('.');
    const mid = Math.floor(secret.length / 2);
    const flip = secret.slice(0, mid) + (secret[mid] === 'A' ? 'B' : 'A') + secret.slice(mid + 1); // a middle character: the last one carries spare bits
    const bad = [`${id}.${flip}`, `${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.${secret}`, id, `${id}.`, `${id}.${secret}x`, 'x', '..%2f..', `${id}.${secret.slice(0, 20)}`];
    const bodies = new Set<string>();
    for (const b of bad) { const r = await tokUpload(b); expect(r.status, b).toBe(403); bodies.add(r.text); }
    expect(bodies.size).toBe(1);
    expect((await tokUpload(t.token)).status).toBe(201); // still good after the wrong guesses
  });
  it('lasts 15 minutes: a late one is refused', async () => {
    const t = await svc().createToken(w.ana, mine);
    const exp = new Date(t.expires_at).getTime() - Date.now();
    expect(exp).toBeGreaterThan(14 * 60_000); expect(exp).toBeLessThanOrEqual(15 * 60_000 + 1500);
    await db.admin.query("update nyx.import_tokens set expires_at = now() - interval '1 second' where id = $1", [t.token.split('.')[0]]);
    expect((await tokUpload(t.token)).status).toBe(403);
  });
  it('is stored only as a hash, and is bound to its place: a place in the body is ignored', async () => {
    const t = await svc().createToken(w.ana, parsePlace(`team:${w.atlas}`));
    const row = (await db.admin.query('select secret_hash, place, team_id from nyx.import_tokens where id = $1', [t.token.split('.')[0]])).rows[0];
    expect(row.secret_hash.length).toBe(32);
    expect(t.token).not.toContain(row.secret_hash.toString('hex'));
    expect(JSON.stringify(row)).not.toContain(t.token.split('.')[1]);
    const r = await tokUpload(t.token, ZIP, [{ name: 'place', data: 'mine' }]);
    expect(r.status).toBe(201);
    expect((await ana.get(`/api/imports/${r.json.import_id}`)).json.import.place).toMatchObject({ kind: 'team', id: w.atlas });
  });
  it('needs a curator to make a shared-place token, and the right again at upload time', async () => {
    await expect(svc().createToken(w.ben, parsePlace(`team:${w.atlas}`))).rejects.toMatchObject({ status: 403 });
    await expect(svc().createToken(w.ben, parsePlace('company'))).rejects.toMatchObject({ status: 403 });
    const t = await svc().createToken(w.ana, parsePlace(`team:${w.atlas}`));
    await db.admin.query('update nyx.team_members set curator = false where team_id = $1 and user_id = $2', [w.atlas, w.ana]);
    try {
      const r = await tokUpload(t.token);
      expect(r.status).toBe(403); expect(r.json.error.code).toBe('not_yours');
      expect((await tokUpload(t.token)).json.error.code).toBe('bad_token'); // and it is used up
    } finally { await db.admin.query('update nyx.team_members set curator = true where team_id = $1 and user_id = $2', [w.atlas, w.ana]); }
  });
  it('a person who is disabled after asking cannot use it', async () => {
    const u = (await db.admin.query("insert into nyx.users (handle, display_name) values ('zed', 'Zed') returning id")).rows[0].id;
    const t = await svc().createToken(u, mine);
    await db.admin.query('update nyx.users set disabled = true where id = $1', [u]);
    expect((await tokUpload(t.token)).status).toBe(403);
  });
  it('two uploads at the same moment with one token: exactly one wins; the others are told "used" (403) or "no room right now" (429, which does not use the token)', async () => {
    const t = await svc().createToken(w.ana, mine);
    const rs = await Promise.all([tokUpload(t.token), tokUpload(t.token), tokUpload(t.token)]);
    const codes = rs.map((r) => r.status).sort();
    // One person's open uploads share one byte budget, and the first upload is granted all of it: a racing upload is refused for room (429) BEFORE the token is
    // used, so that refusal never uses the token up. Which of 403 or 429 a loser gets depends only on whether it reached the token, never on a second 201.
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c !== 201).every((c) => c === 403 || c === 429)).toBe(true);
    // the token is used exactly once, however the race fell
    expect((await tokUpload(t.token)).status).toBe(403);
  });
  it('the token itself is single use under a race: of three consumers at the same moment exactly one gets it', async () => {
    const t = await svc().createToken(w.ana, mine);
    const id = t.token.split('.')[0];
    const got = await Promise.all([svc().consumeToken(id), svc().consumeToken(id), svc().consumeToken(id)]);
    expect(got.filter(Boolean)).toHaveLength(1);
  });
  it('POST only; and a client that keeps guessing is slowed (429)', async () => {
    const t = await svc().createToken(w.ana, mine);
    expect((await fetch(`${api.base}/upload/import/${t.token}`)).status).toBe(405);
    expect((await tokUpload(t.token)).status).toBe(201);
    const s = await startApi(db, { imports: { dir: scratch() }, clock: { now: () => 1_000_000 } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 14; i++) codes.push((await fetch(`${s.base}/upload/import/guess${i}`, { method: 'POST' })).status);
      expect(codes.slice(0, 10).every((c) => c === 403)).toBe(true);
      expect(codes.slice(10).every((c) => c === 429)).toBe(true);
    } finally { await s.close(); }
  });
  it('the token is never logged: not in the request log, not in the server\'s error output', async () => {
    const t = await svc().createToken(w.ana, mine);
    const [id, secret] = t.token.split('.');
    await tokUpload(t.token); await tokUpload(t.token); await tokUpload(`${id}.${secret}zz`);
    await rawExchange(Number(new URL(api.base).port), [{ data: `POST /upload/import/${t.token} HTTP/1.1\r\nhost: x\r\ncontent-type: multipart/form-data; boundary=Q\r\ncontent-length: 40\r\n\r\n--Q\r\nbroken` }], 700);
    const all = JSON.stringify(logs) + errors.join('\n');
    expect(all).not.toContain(secret); expect(all).not.toContain(id);
    expect(logs.some((l) => String(l.path).startsWith('/upload/import/'))).toBe(true); // it was logged, redacted
  });
  it('has one spelling: the same secret with a different last character is not accepted', async () => {
    const t = await svc().createToken(w.ana, mine);
    const [id, secret] = t.token.split('.');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const decodes = (c: string) => Buffer.from(secret.slice(0, -1) + c, 'base64url').equals(Buffer.from(secret, 'base64url'));
    const twins = [...alphabet].filter((c) => c !== secret.slice(-1) && decodes(c));
    expect(twins.length).toBe(3); // four spellings decode to one secret
    for (const c of twins) expect((await tokUpload(`${id}.${secret.slice(0, -1)}${c}`)).status).toBe(403);
    expect((await tokUpload(t.token)).status).toBe(201);
  });
  it('a refusal for room (busy, too many imports) does not use the token up; one for a bad token never reads the body and hangs up', async () => {
    const dir3 = scratch();
    const s = await startApi(db, { imports: { dir: dir3, maxActive: 0 } });
    try {
      const t = await new ImportService(db.app, { dir: dir3 }).createToken(w.ana, mine);
      const m = multipart([{ name: 'zip', filename: 'n.zip', data: ZIP }]);
      const go = (base: string) => fetch(`${base}/upload/import/${t.token}`, { method: 'POST', headers: { 'content-type': m.type }, body: new Uint8Array(m.body) });
      const busy = await go(s.base);
      expect(busy.status).toBe(503);
      expect((await tokUpload(t.token)).status).toBe(201); // the same token, on a server with room
    } finally { await s.close(); }
    // hang up: a wrong token with a big declared body is answered at once, with the connection closed
    const port = Number(new URL(api.base).port);
    const r = await rawExchange(port, [{ data: `POST /upload/import/${'3f1c2b9e-77a4-4d51-9a4e-2f0b7c1d8e55'}.${'A'.repeat(43)} HTTP/1.1\r\nhost: x\r\ncontent-type: multipart/form-data; boundary=Q\r\ncontent-length: 50000000\r\n\r\n--Q\r\n` }], 2500);
    expect(r.status).toBe(403);
    expect(r.text.toLowerCase()).toContain('connection: close');
    expect(r.closed).toBe(true);
    const g = await rawExchange(port, [{ data: `GET /upload/import/${'A'.repeat(30)} HTTP/1.1\r\nhost: x\r\ncontent-length: 5000000\r\n\r\nxxxx` }], 2500);
    expect(g.status).toBe(405); expect(g.closed).toBe(true);
  });
  it('is compared in constant time (the source says so), after a lookup by its public id only', () => {
    const src = readFileSync(new URL('../src/imports.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/timingSafeEqual\(sha256\(/);
    expect(src).not.toMatch(/secret_hash\s*===|===\s*peek\.secret_hash/);
  });
});

describe('expiry and cleanup', () => {
  const ids = async (u: string, state: string) => (await db.admin.query('select id from nyx.imports where user_id = $1 and state = $2', [u, state])).rows.map((r) => r.id as string);
  it('after 24 hours an import is expired: it says so, cannot be committed, and the sweep removes its files', async () => {
    const r = (await uploadZip(ana, api, ZIP)).json.import;
    expect(new Date(r.expires_at).getTime() - new Date(r.created_at).getTime()).toBeGreaterThan(23.9 * 3600_000);
    expect(existsSync(join(dir, r.id))).toBe(true);
    await db.admin.query("update nyx.imports set expires_at = now() - interval '1 minute' where id = $1", [r.id]);
    expect((await ana.get(`/api/imports/${r.id}`)).json.import.state).toBe('expired'); // before any sweep
    const c = await ana.post(`/api/imports/${r.id}/commit`);
    expect(c.status).toBe(409); expect(c.json.error.code).toBe('expired');
    expect((await db.admin.query("select count(*)::int n from nyx.pages where owner_user = $1 and source_id like 'upload/Tok%'", [w.ana])).rows[0].n).toBe(0);
    await svc().sweep();
    expect(existsSync(join(dir, r.id))).toBe(false);
    expect((await ana.get(`/api/imports/${r.id}`)).json.import.state).toBe('expired');
    expect((await ana.get(`/api/imports/${r.id}/items`)).status).toBe(200); // the list stays, the files do not
  });
  it('the sweep removes folders nothing owns, finishes an upload that never ended, and leaves live imports and other folders alone', async () => {
    const live = (await uploadZip(ana, api, ZIP)).json.import.id;
    const orphan = '11111111-2222-4333-8444-555555555555';
    mkdirSync(join(dir, orphan, 'files'), { recursive: true }); writeFileSync(join(dir, orphan, 'files', 'x.md'), 'x');
    mkdirSync(join(dir, 'not-an-import-folder'));
    const stuck = (await db.admin.query("insert into nyx.imports (user_id, place, state, created_at) values ($1, 'mine', 'uploading', now() - interval '2 hours') returning id", [w.ana])).rows[0].id;
    mkdirSync(join(dir, stuck, 'files'), { recursive: true });
    const fresh = (await db.admin.query("insert into nyx.imports (user_id, place, state) values ($1, 'mine', 'uploading') returning id", [w.ana])).rows[0].id;
    mkdirSync(join(dir, fresh, 'files'), { recursive: true });
    await svc().sweep();
    expect(existsSync(join(dir, orphan))).toBe(false);
    expect(existsSync(join(dir, stuck))).toBe(false);
    expect((await db.admin.query('select state from nyx.imports where id = $1', [stuck])).rows[0].state).toBe('failed');
    expect(existsSync(join(dir, live))).toBe(true); expect(existsSync(join(dir, fresh))).toBe(true); expect(existsSync(join(dir, 'not-an-import-folder'))).toBe(true);
    await db.admin.query("update nyx.imports set state = 'cancelled' where id = $1", [fresh]);
    await svc().sweep();
    expect(existsSync(join(dir, fresh))).toBe(false);
  });
  it('a folder made a moment ago is not swept (its upload may be just starting), unlike one that has aged', async () => {
    const d = scratch();
    const young = join(d, 'bbbbbbbb-0000-4000-8000-000000000001'); const old = join(d, 'bbbbbbbb-0000-4000-8000-000000000002');
    mkdirSync(young); mkdirSync(old);
    const t = new Date(Date.now() - 3600_000); (await import('node:fs')).utimesSync(old, t, t);
    await new ImportService(db.app, { dir: d }).sweep(); // the default grace period
    expect(existsSync(young)).toBe(true); expect(existsSync(old)).toBe(false);
  });
  it('it runs at start and every hour', async () => {
    const orphan = (n: string) => { mkdirSync(join(dir, n, 'files'), { recursive: true }); return join(dir, n); };
    const a = orphan('aaaaaaaa-0000-4000-8000-000000000001');
    const s = new ImportService(db.app, { dir, sweepGraceMs: 0 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let h: { stop(): void } | null = null;
    try {
      h = s.start();
      await vi.waitFor(() => expect(existsSync(a)).toBe(false), { timeout: 5000, interval: 25 }); // at start
      const b = orphan('aaaaaaaa-0000-4000-8000-000000000002');
      await vi.advanceTimersByTimeAsync(3_599_000);
      await new Promise((r) => setTimeout(r, 150));
      expect(existsSync(b)).toBe(true); // not yet an hour
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(existsSync(b)).toBe(false), { timeout: 5000, interval: 25 });
    } finally { h?.stop(); vi.useRealTimers(); }
    void ids;
  });
  it('the old rows of finished imports are forgotten after 30 days, and unused tokens a day after they lapse', async () => {
    const old = (await db.admin.query("insert into nyx.imports (user_id, place, state, created_at) values ($1, 'mine', 'done', now() - interval '31 days') returning id", [w.ana])).rows[0].id;
    const t = await svc().createToken(w.ana, mine);
    await db.admin.query("update nyx.import_tokens set expires_at = now() - interval '2 days' where id = $1", [t.token.split('.')[0]]);
    await svc().sweep();
    expect((await db.admin.query('select 1 from nyx.imports where id = $1', [old])).rows).toHaveLength(0);
    expect((await db.admin.query('select 1 from nyx.import_tokens where id = $1', [t.token.split('.')[0]])).rows).toHaveLength(0);
  });
});

describe('a commit that is stopped halfway', () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`Folder ${i % 3}/Note ${i}.md`, `# Note ${i}\nbody ${i} [[Note ${(i + 1) % n}]]\n`]));
  const dupes = async (u: string) => (await db.admin.query("select count(*)::int - count(distinct source_id)::int as d, count(*)::int as n from nyx.pages where owner_user = $1 and source_kind = 'wiki'", [u])).rows[0];
  it('is finished later without a duplicate: pages and their state are written together, a restart re-plans and writes only what is missing', async () => {
    const dir2 = scratch();
    let died = false;
    const a = await startApi(db, { imports: { dir: dir2, afterChunk: (_id, n) => { if (n === 1 && !died) { died = true; return 'die'; } } } });
    try {
      const c = await new Client(a).signIn('ben');
      const imp = (await uploadZip(c, a, zipOf(many(130)))).json.import;
      expect(imp.counts.new).toBe(130);
      const first = await c.post(`/api/imports/${imp.id}/commit`);
      expect(first.status).toBe(503); // the server "died" after the second batch
      expect((await db.admin.query('select state from nyx.imports where id = $1', [imp.id])).rows[0].state).toBe('committing');
      const half = await dupes(w.ben);
      expect(half).toEqual({ d: 0, n: 100 }); // two whole batches of 50, never a partial one
      // while it is stuck, asking again changes nothing and says it is still going
      expect((await c.post(`/api/imports/${imp.id}/commit`)).json.import.state).toBe('committing');
      // a "restarted server": a new service on the same database and folder takes it over
      const restarted = new ImportService(db.app, { dir: dir2, sweepGraceMs: 0 });
      expect(await restarted.resumeStuck(0)).toBe(1);
      const done = (await c.get(`/api/imports/${imp.id}`)).json.import;
      expect(done.state).toBe('done');
      expect(done.result).toMatchObject({ created: 130, updated: 0, unchanged: 0 });
      expect(await dupes(w.ben)).toEqual({ d: 0, n: 130 });
      // once more is still nothing new
      expect((await c.post(`/api/imports/${imp.id}/commit`)).json.import.result).toEqual(done.result);
      expect(await dupes(w.ben)).toEqual({ d: 0, n: 130 });
      expect(existsSync(join(dir2, imp.id))).toBe(false);
    } finally { await a.close(); }
  });
  it('is not taken over while its heartbeat is fresh, and a second server finds nothing to do', async () => {
    const dir2 = scratch();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const a = await startApi(db, { imports: { dir: dir2, afterChunk: async (_id, n) => { if (n === 0) await gate; } } });
    try {
      const c = await new Client(a).signIn('cleo');
      const imp = (await uploadZip(c, a, zipOf(many(60)))).json.import;
      const p = c.post(`/api/imports/${imp.id}/commit`);
      await vi.waitFor(async () => expect((await db.admin.query('select state from nyx.imports where id = $1', [imp.id])).rows[0].state).toBe('committing'), { timeout: 5000 });
      const other = new ImportService(db.app, { dir: dir2, sweepGraceMs: 0 });
      expect(await other.resumeStuck(120)).toBe(0);
      // cancelling a run that is being written is refused, and its files stay
      const cx = await c.del(`/api/imports/${imp.id}`);
      expect(cx.status).toBe(409); expect(cx.json.error.code).toBe('not_cancellable');
      expect(existsSync(join(dir2, imp.id))).toBe(true);
      // a second commit of the same run, in the same server, waits for the first and answers the same run
      const q = c.post(`/api/imports/${imp.id}/commit`);
      release();
      const [x, y] = await Promise.all([p, q]);
      expect(x.json.import.state).toBe('done'); expect(y.json.import).toEqual(x.json.import);
      expect(x.json.import.result.created).toBe(60);
    } finally { release(); await a.close(); }
  });
  it('a database that goes away mid-commit gives the run back: commit again, nothing doubled', async () => {
    const dir2 = scratch();
    let fail = true;
    const a = await startApi(db, { imports: { dir: dir2, afterChunk: () => { if (fail) { fail = false; throw new Error('db gone'); } } } });
    try {
      const c = await new Client(a).signIn('ben');
      const before = (await dupes(w.ben)).n;
      const imp = (await uploadZip(c, a, zipOf(Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`Again/N${i}.md`, `# Again ${i}\n`]))))).json.import;
      const r1 = await c.post(`/api/imports/${imp.id}/commit`);
      expect(r1.status).toBe(503);
      const r2 = await c.post(`/api/imports/${imp.id}/commit`);
      expect(r2.status).toBe(200); expect(r2.json.import.state).toBe('done'); expect(r2.json.import.result.created).toBe(80);
      expect(await dupes(w.ben)).toEqual({ d: 0, n: before + 80 });
    } finally { await a.close(); }
  });
});
