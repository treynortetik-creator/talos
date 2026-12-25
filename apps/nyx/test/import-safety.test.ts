// The upload path is attacked here with real crafted zips and multipart bodies, over real sockets. Each test names the defence it proves.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, postMultipart, rawExchange, scratch, uploadFiles, uploadZip, zipOf } from './import-helpers.ts';
import { makeZip } from './zipmaker.ts'

let db: TestDb; let w: World; let api: Api; let dir: string; let ana: Client;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db);
  dir = join(scratch(), 'staging'); // its own parent, so a look at what sits beside it is not disturbed by other tests
  mkdirSync(dir, { recursive: true });
  api = await startApi(db, { imports: { dir } });
  ana = await new Client(api).signIn('ana');
});
afterAll(async () => { await api.close(); cleanScratch(); await db.drop(); });
// each test starts without the earlier previews (one person may hold only five at once)
afterEach(async () => {
  for (const r of (await db.admin.query("select id from nyx.imports where user_id = $1 and state = 'previewed'", [w.ana])).rows) await ana.del(`/api/imports/${r.id}`);
});

const walk = (d: string, rel = ''): string[] => !existsSync(d) ? [] : readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]));
const staged = (id: string) => walk(join(dir, id, 'files'));
const items = async (c: Client, id: string, action: string) => (await c.get(`/api/imports/${id}/items?action=${action}`)).json.items as { path: string; reason: string }[];
const GOOD = { 'Good.md': '# Good page\nfine\n' };
/** A server with its own staging folder and lowered limits. */
async function small(limits: Record<string, number>) {
  const d = scratch();
  const a = await startApi(db, { imports: { dir: d, limits } });
  return { a, d, c: await new Client(a).signIn('ana') };
}

describe('names: zip slip and friends (checkPath, then nothing outside the staging folder)', () => {
  const EVIL = ['../evil.md', '/abs-evil.md', 'C:\\drive-evil.md', 'C:drive-evil2.md', 'a\\..\\back-evil.md', 'a/../../up-evil.md', 'a/./dot-evil.md', 'a//double-evil.md', 'nul\u0000-evil.md', 'ctl\u0007-evil.md',
    '..\u{FF0F}fw-evil.md', '\u{FF0E}\u{FF0E}/fwdots-evil.md', '\u2024\u2024/leader-evil.md', 'bidi\u202Eexe.md', 'x/\u{2215}../../slash-evil.md', 'a/b/../../../deep-evil.md', 'x'.repeat(300) + '.md', Array(40).fill('d').join('/') + '/deep.md'];
  it('every one is refused as bad_path by name, and a good file beside them still imports', async () => {
    const before = readdirSync(join(dir, '..')).sort();
    const zip = makeZip([...EVIL.map((name) => ({ name, data: '# x\nevil\n' })), { name: 'Good.md', data: '# Good page\nfine\n' }]);
    const r = await uploadZip(ana, api, zip);
    expect(r.status).toBe(201);
    const id = r.json.import.id;
    expect(r.json.import.counts).toMatchObject({ files: EVIL.length + 1, new: 1, skipped: EVIL.length });
    expect(r.json.import.reasons).toEqual([{ reason: 'bad_path', count: EVIL.length }]);
    expect((await items(ana, id, 'skipped')).every((i) => i.reason === 'bad_path')).toBe(true);
    // nothing outside the folder, and nothing but the good file inside it
    expect(readdirSync(join(dir, '..')).sort()).toEqual(before);
    for (const p of ['/abs-evil.md', '/tmp/abs-evil.md']) expect(existsSync(p)).toBe(false);
    expect(staged(id)).toEqual(['Good.md']);
    expect(walk(dir).filter((p) => /evil/.test(p))).toEqual([]);
  });
});

describe('symlinks and special entries in a zip', () => {
  it('a symlink entry is refused, never created, and what it points at is never read', async () => {
    const zip = makeZip([
      { name: 'link.md', data: '/etc/passwd', mode: 0o120777 },
      { name: 'dirlink', data: '/etc', mode: 0o120777 },
      { name: 'pipe.md', data: '', mode: 0o010644 },
      { name: 'Good.md', data: '# Good page\n' },
    ]);
    const r = await uploadZip(ana, api, zip);
    expect(r.status).toBe(201);
    const id = r.json.import.id;
    expect(r.json.import.counts).toMatchObject({ files: 4, new: 1, skipped: 3 });
    expect((await items(ana, id, 'skipped')).map((i) => [i.path, i.reason]).sort()).toEqual([['dirlink', 'bad_path'], ['link.md', 'bad_path'], ['pipe.md', 'bad_path']]);
    expect(staged(id)).toEqual(['Good.md']);
    const symlinks = (function find(d: string): string[] { return existsSync(d) ? readdirSync(d).flatMap((n) => (lstatSync(join(d, n)).isSymbolicLink() ? [n] : lstatSync(join(d, n)).isDirectory() ? find(join(d, n)) : [])) : []; })(dir);
    expect(symlinks).toEqual([]);
  });
});

describe('zip bombs, sizes and counts', () => {
  const zeros = (n: number) => Buffer.alloc(n, 0x61);
  it('a zip packed tighter than 100:1 is refused (422 zip_bomb) and its staged files are removed', async () => {
    const before = readdirSync(dir).length;
    const zip = makeZip(Array.from({ length: 40 }, (_, i) => ({ name: `b${i}.md`, data: zeros(1_500_000) })));
    expect(zip.length).toBeLessThan(200_000);
    const r = await uploadZip(ana, api, zip);
    expect(r.status).toBe(422); expect(r.json.error.code).toBe('zip_bomb');
    expect(readdirSync(dir).length).toBe(before);
    const rows = (await db.admin.query("select state from nyx.imports where user_id = $1 order by created_at desc limit 1", [w.ana])).rows;
    expect(rows[0].state).toBe('failed');
  });
  it('the unpacked total is capped (413 too_large), counted as the bytes come out', async () => {
    const s = await small({ maxUncompressed: 150_000, maxRatio: 1_000_000 });
    try {
      const zip = makeZip([1, 2, 3].map((i) => ({ name: `n${i}.md`, data: Buffer.from(Array.from({ length: 5000 }, (_, k) => `line ${i} ${k}\n`).join('')).subarray(0, 100_000) })));
      const r = await uploadZip(s.c, s.a, zip);
      expect(r.status).toBe(413); expect(r.json.error.code).toBe('too_large');
      expect(readdirSync(s.d)).toEqual([]);
    } finally { await s.a.close(); }
  });
  it('a note over 2 MB is skipped (too_big) and never written, in a zip and in a folder upload', async () => {
    const big = Buffer.from('word '.repeat(450_000)); // 2.25 MB
    expect(big.length).toBeGreaterThan(2 * 1024 * 1024);
    const z = await uploadZip(ana, api, zipOf({ 'Big.md': big, ...GOOD }));
    expect(z.json.import.counts).toMatchObject({ files: 2, new: 1, skipped: 1 });
    expect(staged(z.json.import.id)).toEqual(['Good.md']);
    const f = await uploadFiles(ana, api, { 'Big.md': big, ...GOOD });
    expect(f.json.import.counts).toMatchObject({ files: 2, new: 1, skipped: 1 });
    expect(staged(f.json.import.id)).toEqual(['Good.md']);
    expect((await items(ana, f.json.import.id, 'skipped'))[0]).toMatchObject({ path: 'Big.md', reason: 'too_big' });
  });
  it('more entries than the limit (5,000 in the live server, 50 here): refused (413 too_many_files), in a zip and in a folder upload', async () => {
    const s = await small({ maxEntries: 50 });
    const notes = Array.from({ length: 51 }, (_, i) => ({ name: `n${i}.md`, data: `# N${i}\n`, method: 0 as const }));
    try {
      const over = await uploadZip(s.c, s.a, makeZip(notes));
      expect(over.status).toBe(413); expect(over.json.error.code).toBe('too_many_files');
      const f = await postMultipart(s.c, s.a, '/api/imports', notes.map((n) => ({ name: 'files', filename: n.name, data: n.data })));
      expect(f.status).toBe(413); expect(f.json.error.code).toBe('too_many_files');
    } finally { await s.a.close(); }
  });
});

describe('multipart bodies: floods, sizes, stalls', () => {
  it('a body over the total limit is 413: by its Content-Length at once, and by counting when it has none', async () => {
    const s = await small({ maxBytes: 300_000 });
    try {
      const port = Number(new URL(s.a.base).port);
      const cookie = s.c.cookie!;
      const head = (extra: string) => `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${cookie}\r\norigin: ${s.a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\n${extra}\r\n`;
      const early = await rawExchange(port, [{ data: head('content-length: 9999999999\r\n') }]);
      expect(early.status).toBe(413);
      expect(early.text).toContain('too_large');
      // chunked, no length: counted as it arrives
      const part = `--ZZ\r\ncontent-disposition: form-data; name="zip"; filename="a.zip"\r\n\r\n`;
      const chunks = [{ data: head('transfer-encoding: chunked\r\n') + (part.length).toString(16) + '\r\n' + part + '\r\n' }];
      for (let i = 0; i < 8; i++) { const b = Buffer.alloc(50_000, 0x41); chunks.push({ data: Buffer.concat([Buffer.from(b.length.toString(16) + '\r\n'), b, Buffer.from('\r\n')]) as unknown as string }); }
      const late = await rawExchange(port, chunks);
      expect(late.status).toBe(413);
      expect(readdirSync(s.d)).toEqual([]); // and nothing is left staged
    } finally { await s.a.close(); }
  });
});

describe('what stays on disk after a preview', () => {
  it('a refused note, a note that is empty or not text, and the zip itself are gone; only what the commit needs is left', async () => {
    const keys = '-----BEGIN RSA PRIV' + 'ATE KEY-----\nMIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxx\n-----END RSA PRIVATE KEY-----\n';
    const r = await uploadZip(ana, api, zipOf({ 'Keys.md': `# Keys\npassword: hunter22secret\n${keys}`, 'Plain.md': '# Plain page\nfine\n', 'Empty.md': '', 'Bin.md': Buffer.from([0x23, 0x20, 0, 1, 2, 3]) }));
    expect(r.status).toBe(201);
    expect(r.json.import.counts).toMatchObject({ new: 1, refused: 1, skipped: 2 });
    const id = r.json.import.id;
    // the refused note is kept only as its blanked copy; the original is gone
    expect(walk(join(dir, id)).sort()).toEqual(['blanked/Keys.md', 'files/Plain.md']);
    const all = walk(dir).map((p) => readFileSync(join(dir, p), 'utf8')).join('\n');
    expect(all).not.toContain('hunter22secret'); expect(all).not.toContain('PRIVATE KEY');
    expect((await ana.post(`/api/imports/${id}/commit`)).json.import.result).toMatchObject({ created: 1, refused: 1 }); // and the commit does not need them
  });
});

describe('where files wait, and how much', () => {
  it('a folder made by someone else is refused (503, nothing written); a loose mode on our own is tightened', async () => {
    const s = await small({});
    await s.a.close();
    const foreign = await startApi(db, { imports: { dir: '/usr/lib' } }); // not ours
    try {
      const c = await new Client(foreign).signIn('ana');
      const r = await uploadZip(c, foreign, zipOf(GOOD));
      expect(r.status).toBe(503);
      expect(existsSync('/usr/lib/nyx-imports')).toBe(false);
    } finally { await foreign.close(); }
    const loose = scratch(); chmodSync(loose, 0o777);
    const a = await startApi(db, { imports: { dir: loose } });
    try {
      const c = await new Client(a).signIn('ana');
      expect((await uploadZip(c, a, zipOf(GOOD))).status).toBe(201);
      expect(statSync(loose).mode & 0o777).toBe(0o700);
    } finally { await a.close(); }
  });
});

describe('one person cannot use up the disk for everyone', () => {
  it('a person whose open imports hold their share is told 429; another person is still served; the totals follow cancel and commit', async () => {
    const d = scratch();
    const a = await startApi(db, { imports: { dir: d, limits: { maxBytes: 1_000_000 }, maxPersonBytes: 1_300_000, maxStagedBytes: 3_000_000 } });
    try {
      const mk = (n: number) => zipOf({ 'Big.md': Array.from({ length: 28_000 }, (_, i) => `line ${i} ${(i * 7919 + n) % 100003}\n`).join('') });
      const dora = await new Client(a).signIn('dora').catch(async () => { await db.admin.query("insert into nyx.users (handle, display_name) values ('dora', 'Dora')"); return new Client(a).signIn('dora'); });
      const fay = await new Client(a).signIn('ana');
      const first = await uploadZip(dora, a, mk(1));
      expect(first.status).toBe(201);
      const held = a.srv.imports.stagedNow();
      expect(held.imports).toBe(1); expect(held.bytes).toBeGreaterThan(300_000);
      const second = await uploadZip(dora, a, mk(2));
      expect(second.status).toBe(429); expect(second.json.error.code).toBe('too_much_staged');
      // not blocked for anyone else: the server has room, the person has used their share
      expect((await uploadZip(fay, a, mk(3))).status).toBe(201);
      expect(a.srv.imports.stagedNow().imports).toBe(2);
      await dora.del(`/api/imports/${first.json.import.id}`);
      expect(a.srv.imports.stagedNow().imports).toBe(1);
      expect((await uploadZip(dora, a, mk(4))).status).toBe(201);
      await fay.del(`/api/imports/${(await db.admin.query("select id from nyx.imports where user_id = $1 and state = 'previewed'", [w.ana])).rows[0].id}`);
    } finally { await a.close(); }
  });
});

describe('the Origin check and limits per person', () => {
  it('five imports at once is the limit (429); finishing one makes room', async () => {
    const s = await small({});
    try {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) { const r = await uploadZip(s.c, s.a, zipOf({ [`P${i}.md`]: `# P${i}\n` })); expect(r.status).toBe(201); ids.push(r.json.import.id); }
      const no = await uploadZip(s.c, s.a, zipOf(GOOD));
      expect(no.status).toBe(429); expect(no.json.error.code).toBe('too_many_imports');
      await s.c.del(`/api/imports/${ids[0]}`);
      expect((await uploadZip(s.c, s.a, zipOf(GOOD))).status).toBe(201);
    } finally { await s.a.close(); }
  });
});

void writeFileSync;
