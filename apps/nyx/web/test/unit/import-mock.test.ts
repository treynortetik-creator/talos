// The mock core's import routes keep the contract's shapes: every answer is read by the same validators the app uses, every error code has a trigger, and the fixture's numbers add up.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PATHS } from '../../src/lib/server/paths.ts';
import { parseImportItems, parseImportPlaces, parseImportRun, parseImportRuns, parseImportUndo } from '../../src/lib/server/validate-import.ts';
import { importsHandle, resetImports, testRoute } from '../mock/imports.ts';

const PUBLIC = 'http://localhost:44942';
let server: http.Server;
let base = '';
beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const readBody = (): Promise<string> => new Promise((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => ok(s)); });
    if (testRoute({ pathname, method: req.method ?? 'GET', json, req })) return;
    if (!(await importsHandle({ method: req.method ?? 'GET', pathname, searchParams, req, res, json, origin, PUBLIC, readBody }))) json(404, { error: 'x' });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));
beforeEach(() => resetImports(''));

const call = async (method: string, path: string, body?: unknown, origin: string | null = PUBLIC) => {
  const r = await fetch(base + path, { method, headers: { ...(origin ? { origin } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const upload = async (flags = '', files: [string, string][] = [['zip', 'notes.zip']]) => {
  resetImports(flags);
  const fd = new FormData();
  fd.append('place', 'mine');
  for (const [n, f] of files) fd.append(n, new File(['x'], f));
  const r = await fetch(`${base}/api/imports`, { method: 'POST', headers: { origin: PUBLIC }, body: fd });
  return { status: r.status, body: (await r.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

describe('the upload', () => {
  it('answers 201 { import } that the app reads, already previewed', async () => {
    const r = await upload();
    expect(r.status).toBe(201);
    const run = parseImportRun(r.body);
    expect(run).toMatchObject({ state: 'previewed', place: { kind: 'mine', id: null, name: 'Mine' }, result: null });
    expect(Date.parse(run.expiresAt) - Date.parse(run.createdAt)).toBe(24 * 3_600_000);
  });
  it('the full fixture adds up: 142 ready, 6 not brought in, 1 repeat, 6 held back', async () => {
    const run = parseImportRun((await upload()).body);
    expect(run.counts).toEqual({ files: 155, new: 120, changed: 15, same: 7, duplicate: 1, skipped: 6, refused: 6 });
    const c = run.counts;
    expect(c.new + c.changed + c.same + c.duplicate + c.skipped + c.refused).toBe(c.files);
    expect(run.reasons).toEqual([{ reason: 'hidden', count: 3 }, { reason: 'secret', count: 6 }, { reason: 'same_title', count: 2 }, { reason: 'too_big', count: 2 }, { reason: 'not_a_note', count: 1 }, { reason: 'same_path', count: 1 }].sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)));
    expect(run.links).toEqual({ total: 310, resolved: 298, unresolved: 9, ambiguous: 3 });
    expect(run.sections.map((s) => s.name)).toEqual(['Glaze', 'Old', 'Projects / Atlas']);
  });
  it('every error of the contract has a trigger, with the status and code of the core', async () => {
    const want: Record<string, [number, string]> = {
      too_large: [413, 'too_large'], too_many_files: [413, 'too_many_files'], zip_bomb: [422, 'zip_bomb'], bad_zip: [422, 'bad_zip'], unreadable_upload: [422, 'unreadable_upload'], upload_stalled: [408, 'upload_stalled'],
      upload_too_slow: [408, 'upload_too_slow'], too_many_imports: [429, 'too_many_imports'], too_much_staged: [429, 'too_much_staged'], busy: [503, 'busy'], not_yours: [403, 'not_yours'], unsupported: [415, 'unsupported_media_type'],
    };
    for (const [flag, [status, code]] of Object.entries(want)) {
      const r = await upload(`up=${flag}`);
      expect([r.status, r.body.error.code], flag).toEqual([status, code]);
    }
  });
  it('a place that is not yours is 403 not_yours, and the origin is judged', async () => {
    resetImports('');
    const fd = new FormData();
    fd.append('place', 'company');
    fd.append('zip', new File(['x'], 'a.zip'));
    expect((await fetch(`${base}/api/imports`, { method: 'POST', headers: { origin: PUBLIC }, body: fd })).status).toBe(403);
    const fd2 = new FormData();
    fd2.append('zip', new File(['x'], 'a.zip'));
    expect((await fetch(`${base}/api/imports`, { method: 'POST', headers: { origin: 'http://evil.example' }, body: fd2 })).status).toBe(403);
  });
  it('keeps what it saw: the parts, their file names, the place', async () => {
    await upload('', [['files', 'Wiki/Home.md'], ['files', 'Wiki/Plan.md']]);
    const seen = (await (await fetch(`${base}/__imports`)).json()) as { uploads: { parts: { name: string; filename: string | null }[]; place: string | null }[] };
    expect(seen.uploads[0]!.place).toBe('mine');
    expect(seen.uploads[0]!.parts).toEqual([{ name: 'place', filename: null }, { name: 'files', filename: 'Wiki/Home.md' }, { name: 'files', filename: 'Wiki/Plan.md' }]);
  });
});

describe('places and the list (the core is still building them)', () => {
  it('Mine alone by default, three with places=three, and a 404 where there is no route yet', async () => {
    expect(parseImportPlaces((await call('GET', PATHS.importPlaces)).body).map((p) => p.kind)).toEqual(['mine']);
    resetImports('places=three');
    expect(parseImportPlaces((await call('GET', PATHS.importPlaces)).body).map((p) => [p.kind, p.name])).toEqual([['mine', 'Mine'], ['team', 'Atlas'], ['company', 'Example Co']]);
    resetImports('places=missing,list=missing');
    expect((await call('GET', PATHS.importPlaces)).status).toBe(404);
    expect((await call('GET', PATHS.importRuns('previewed'))).status).toBe(404);
  });
  it('waiting=2 starts two previewed imports, newest first; a state that is not one is 422', async () => {
    resetImports('waiting=2');
    const l = parseImportRuns((await call('GET', PATHS.importRuns('previewed'))).body);
    expect(l).toHaveLength(2);
    expect(l.every((r) => r.state === 'previewed')).toBe(true);
    expect((await call('GET', '/api/imports?state=sometime')).status).toBe(422);
  });
});

describe('a run', () => {
  const made = async (flags = '') => parseImportRun((await upload(flags)).body);
  it('items: by action, paged by the core\'s own cursor, with no page text', async () => {
    const run = await made();
    const first = parseImportItems((await call('GET', PATHS.importItems(run.id, { action: 'new', cursor: null, limit: 50 }))).body);
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    const second = parseImportItems((await call('GET', PATHS.importItems(run.id, { action: 'new', cursor: first.nextCursor, limit: 50 }))).body);
    expect(second.items[0]!.path).not.toBe(first.items[0]!.path);
    const third = parseImportItems((await call('GET', PATHS.importItems(run.id, { action: 'new', cursor: second.nextCursor, limit: 50 }))).body);
    expect([first.items.length, second.items.length, third.items.length, third.nextCursor]).toEqual([50, 50, 20, null]);
    expect((await call('GET', PATHS.importItems(run.id, { action: 'new', cursor: 'bad', limit: 50 }))).status).toBe(400);
    expect((await call('GET', `/api/imports/${run.id}/items?action=maybe`)).status).toBe(400);
    const refused = parseImportItems((await call('GET', PATHS.importItems(run.id, { action: 'refused', cursor: null, limit: 500 }))).body);
    expect(refused.items.map((i) => [i.path, i.secret.map((s) => s.kind)])).toEqual([['Deploy sk-….md', ['secret in the file name']], ['Keys.md', ['private key block']], ['Latin1.md', ["couldn't be read to blank"]], ['Passwords.md', ['file name that says it holds secrets']], ['Stuck.md', ['still looks secret after blanking']], ['Wifi.md', ['API key', ...Array(191).fill('password line')]]]);
  });
  it('release: the blanked ones move to new (secret_blanked, keeping where the secrets were); the two that cannot are 422 with the list, at upload time already', async () => {
    const run = await made();
    const bad = await call('POST', PATHS.importRelease(run.id), { paths: ['Deploy sk-….md', 'Stuck.md', 'Home.md'] });
    expect([bad.status, bad.body.error.code, bad.body.error.paths]).toEqual([422, 'cannot_release', ['Deploy sk-….md', 'Stuck.md', 'Home.md']]);
    const ok = parseImportRun((await call('POST', PATHS.importRelease(run.id), { paths: ['Wifi.md', 'Passwords.md'] })).body);
    expect(ok.counts).toMatchObject({ new: 122, refused: 4 });
    expect(ok.reasons.find((r) => r.reason === 'secret_blanked')?.count).toBe(2);
    expect(ok.reasons.find((r) => r.reason === 'secret')?.count).toBe(4);
    const again = parseImportRun((await call('POST', PATHS.importRelease(run.id), { paths: ['Wifi.md'] })).body);
    expect(again.counts.new).toBe(122); // twice is a no-op
    const news = parseImportItems((await call('GET', PATHS.importItems(run.id, { action: 'new', cursor: null, limit: 500 }))).body);
    expect(news.items.find((i) => i.path === 'Wifi.md')!.secret).toEqual([{ line: 4, kind: 'API key' }, ...Array.from({ length: 191 }, (_, i) => ({ line: 9 + i, kind: 'password line' }))]);
    expect((await call('POST', PATHS.importRelease(run.id), { paths: [] })).status).toBe(422);
    expect((await call('POST', PATHS.importRelease(run.id), { paths: ['Wifi.md'] }, 'http://evil.example')).status).toBe(403);
  });
  it('commit: done with its result and undo_until; twice is the same run; a committing run says so for as many reads as set, then is done', async () => {
    const run = await made();
    const done = parseImportRun((await call('POST', PATHS.importCommit(run.id), {})).body);
    expect(done.state).toBe('done');
    expect(done.result).toMatchObject({ created: 120, updated: 15, unchanged: 7, skipped: 6, refused: 6, linksResolved: 298, linksUnresolved: 9 });
    expect(Date.parse(done.undoUntil!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(parseImportRun((await call('POST', PATHS.importCommit(run.id), {})).body).state).toBe('done');
    const slow = await made('commit=slow:2');
    expect(parseImportRun((await call('POST', PATHS.importCommit(slow.id), {})).body).state).toBe('committing');
    const states: string[] = [];
    for (let i = 0; i < 4; i += 1) states.push(parseImportRun((await call('GET', PATHS.importOne(slow.id))).body).state);
    expect(states).toEqual(['committing', 'committing', 'done', 'done']);
  });
  it('commit=drop: the answer never arrives, and the run is committing', async () => {
    const run = await made('commit=drop,polls=1');
    await expect(call('POST', PATHS.importCommit(run.id), {})).rejects.toThrow();
    const states: string[] = [];
    for (let i = 0; i < 3; i += 1) states.push(parseImportRun((await call('GET', PATHS.importOne(run.id))).body).state);
    expect(states).toEqual(['committing', 'done', 'done']);
  });
  it('commit errors: 409 expired, 409 not_previewed, and a 500', async () => {
    for (const [flag, status, code] of [['expired', 409, 'expired'], ['moved', 409, 'not_previewed'], ['fail', 500, 'server_error']] as const) {
      const run = await made(`commit=${flag}`);
      const r = await call('POST', PATHS.importCommit(run.id), {});
      expect([r.status, r.body.error.code], flag).toEqual([status, code]);
    }
  });
  it('noundo leaves undo_until out', async () => {
    const run = await made('noundo');
    expect(parseImportRun((await call('POST', PATHS.importCommit(run.id), {})).body).undoUntil).toBeNull();
  });
  it('undo: the contract\'s answer; a second undo is 200 with the same result and already_undone, not an error; undone_at is set; each 409 and the busy 503', async () => {
    const run = await made();
    await call('POST', PATHS.importCommit(run.id), {});
    const first = await call('POST', PATHS.importUndo(run.id), {});
    expect(first.body.already_undone).toBeUndefined();
    const u = parseImportUndo(first.body);
    expect(u).toMatchObject({ archived: 120, restored: 15, keptEdited: 3, words: '3 pages kept because they were edited after the import' });
    expect(u.run.undoneAt).not.toBeNull();
    // as the core (API.md 21.3): undo_until is null once undone, and the undo's progress says it finished
    expect(u.run.undoUntil).toBeNull();
    expect(u.run.undo).toMatchObject({ finished: true });
    const twice = await call('POST', PATHS.importUndo(run.id), {});
    expect(twice.status).toBe(200);
    expect(twice.body.already_undone).toBe(true);
    expect(parseImportUndo(twice.body)).toMatchObject({ archived: 120, restored: 15 });
    const before = await made();
    expect((await call('POST', PATHS.importUndo(before.id), {})).body.error.code).toBe('not_done');
    for (const [how, status, code] of [['too_late', 409, 'too_late'], ['not_done', 409, 'not_done'], ['busy', 503, 'busy']] as const) {
      const r = await made(`undo=${how}`);
      await call('POST', PATHS.importCommit(r.id), {});
      const a = await call('POST', PATHS.importUndo(r.id), {});
      expect([a.status, a.body.error.code], how).toEqual([status, code]);
    }
  });
  it('cancel: the run is cancelled; a done one is 409 not_cancellable', async () => {
    const run = await made();
    expect(parseImportRun((await call('DELETE', PATHS.importOne(run.id))).body).state).toBe('cancelled');
    const d = await made();
    await call('POST', PATHS.importCommit(d.id), {});
    expect((await call('DELETE', PATHS.importOne(d.id))).body.error.code).toBe('not_cancellable');
    expect((await call('DELETE', PATHS.importOne(run.id), undefined, null)).status).toBe(403);
  });
  it('an import that is not there is 404', async () => {
    expect((await call('GET', PATHS.importOne('1a2b3c4d-5e6f-4a7b-8c9d-0000000000ff'))).status).toBe(404);
  });
});
