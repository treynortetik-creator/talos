// The upload path is attacked here with real crafted zips and multipart bodies, over real sockets. Each test names the defence it proves.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';
import { deflateRawSync } from 'node:zlib';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, postMultipart, rawExchange, scratch, uploadFiles, uploadZip, zipOf } from './import-helpers.ts';
import { multipart, makeZip } from './zipmaker.ts';
import { Stage, checkPath, LIMITS } from '../src/import/stage.ts';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ImportService } from '../src/imports.ts';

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
  it('the same names in a folder upload (a part\'s filename is the path)', async () => {
    const names = ['../evil.md', '/abs-evil.md', 'C:\\drive-evil.md', 'a\\b-evil.md', 'a/../../up-evil.md', '..%2Fx.md'.replace('%2F', '\u{FF0F}')];
    const r = await uploadFiles(ana, api, { ...Object.fromEntries(names.map((n) => [n, '# x\n'])), 'Good.md': '# Good page\n' });
    expect(r.status).toBe(201);
    expect(r.json.import.counts).toMatchObject({ files: names.length + 1, new: 1, skipped: names.length });
    expect(staged(r.json.import.id)).toEqual(['Good.md']);
    expect(walk(dir).filter((p) => /evil/.test(p))).toEqual([]);
  });
  it('a name that is a file in one place and a folder in another cannot make a hole', async () => {
    const r = await uploadZip(ana, api, zipOf({ 'Clash.md': '# Clash\n', 'Other/Notes.md': '# Other\n' }, [{ name: 'Clash.md/inner.md', data: '# Inner\n' }]));
    expect(r.status).toBe(201);
    expect(staged(r.json.import.id).sort()).toEqual(['Clash.md', 'Other/Notes.md']);
    expect((await items(ana, r.json.import.id, 'skipped')).map((i) => [i.path, i.reason])).toEqual([['Clash.md/inner.md', 'bad_path']]);
  });
  it('ordinary unusual names are fine: accents, other scripts, fullwidth brackets, colons, joiners', () => {
    for (const n of ['Café notes.md', '日本語/メモ.md', '（草稿）.md', 'Meeting: Monday.md', 'a b/c d.md', 'emoji \u{1F468}\u200D\u{1F469}.md', 'نص\u200Cعربي.md']) expect(checkPath(n), n).toBe(n.normalize('NFC'));
  });
  it('the same file twice, or two names that differ only by case, make one page and one duplicate', async () => {
    const r = await uploadZip(ana, api, makeZip([{ name: 'Same.md', data: '# First\n' }, { name: 'same.md', data: '# Second\n' }, { name: 'Same.md', data: '# Third\n' }]));
    expect(r.json.import.counts).toMatchObject({ files: 3, new: 1, duplicate: 2 });
    expect((await items(ana, r.json.import.id, 'duplicate')).map((i) => i.reason)).toEqual(['same_path', 'same_path']);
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

describe('symlinks whatever system the zip says made it', () => {
  it('a link mode is refused for a DOS, OS X or unknown host as well', async () => {
    const zip = makeZip([0, 3, 5, 19, 255].map((host) => ({ name: `link${host}.md`, data: '/etc/passwd', mode: 0o120777, host })).concat([{ name: 'Good.md', data: '# Good page\n', mode: 0o100644, host: 19 } as never]));
    const r = await uploadZip(ana, api, zip);
    expect(r.json.import.counts).toMatchObject({ files: 6, new: 1, skipped: 5 });
    expect((await items(ana, r.json.import.id, 'skipped')).every((i) => i.reason === 'bad_path')).toBe(true);
    expect(staged(r.json.import.id)).toEqual(['Good.md']);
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
  it('the ratio limit is what stops it: with it lifted the same zip is read', async () => {
    const s = await small({ maxRatio: 1_000_000 });
    try {
      const zip = makeZip(Array.from({ length: 8 }, (_, i) => ({ name: `b${i}.md`, data: zeros(1_000) })));
      expect((await uploadZip(s.c, s.a, zip)).status).toBe(201);
      const bomb = makeZip(Array.from({ length: 40 }, (_, i) => ({ name: `b${i}.md`, data: zeros(1_500_000) })));
      expect((await uploadZip(s.c, s.a, bomb)).status).toBe(201);
    } finally { await s.a.close(); }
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
  it('sizes in the zip are not believed: a stream longer than declared is refused for that file, a huge declared size is skipped unread', async () => {
    const real = Buffer.alloc(300_000, 0x62);
    const zip = makeZip([
      { name: 'liar.md', data: real, rawCompressed: deflateRawSync(real), declaredSize: 10 },
      { name: 'huge-declared.md', data: '# tiny\n', declaredSize: 3_000_000_000 },
      { name: 'Good.md', data: '# Good page\n' },
    ]);
    const r = await uploadZip(ana, api, zip);
    expect(r.status).toBe(201);
    expect(r.json.import.counts).toMatchObject({ files: 3, new: 1, skipped: 2 });
    expect((await items(ana, r.json.import.id, 'skipped')).map((i) => [i.path, i.reason]).sort()).toEqual([['huge-declared.md', 'too_big'], ['liar.md', 'unreadable']]);
    expect(staged(r.json.import.id)).toEqual(['Good.md']);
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
  it('the 2 MB limit is applied while a note is written: a larger stream is not kept, an exact 2 MB one is', async () => {
    const d = scratch(); const st = new Stage(d, LIMITS); await st.open();
    expect(await st.write('Over.md', Readable.from([Buffer.alloc(2 * 1024 * 1024 + 1, 0x61)]))).toBe(false);
    expect(walk(d)).toEqual([]);
    expect(await st.write('Exact.md', Readable.from([Buffer.alloc(2 * 1024 * 1024, 0x61)]))).toBe(true);
    expect(walk(d)).toEqual(['files/Exact.md']);
  });
  it('more than 5,000 entries: refused (413 too_many_files), in a zip and in a folder upload; 5,000 is fine', async () => {
    const tiny = (n: number) => makeZip(Array.from({ length: n }, (_, i) => ({ name: `n${i}.md`, data: `# N${i}\n`, method: 0 as const })));
    const over = await uploadZip(ana, api, tiny(5001));
    expect(over.status).toBe(413); expect(over.json.error.code).toBe('too_many_files');
    const parts = Array.from({ length: 5001 }, (_, i) => ({ name: 'files', filename: `n${i}.md`, data: `# N${i}\n` }));
    const f = await postMultipart(ana, api, '/api/imports', parts);
    expect(f.status).toBe(413); expect(f.json.error.code).toBe('too_many_files');
    const ok = await uploadZip(ana, api, tiny(5000));
    expect(ok.status).toBe(201); expect(ok.json.import.counts.files).toBe(5000);
    await ana.del(`/api/imports/${ok.json.import.id}`);
  });
  it('a zip with a huge number of folder records is refused before any is read', async () => {
    const dirs = makeZip(Array.from({ length: 20_001 }, (_, i) => ({ name: `d${i}/`, data: '', method: 0 as const })));
    const r = await uploadZip(ana, api, dirs);
    expect(r.status).toBe(413); expect(r.json.error.code).toBe('too_many_files');
  });
  it('a nested zip is never opened: it is not a note, and what is inside it is never read', async () => {
    const inner = makeZip([{ name: 'Inner secret page.md', data: '# Inner secret page\nhidden\n' }]);
    const r = await uploadZip(ana, api, zipOf({ ...GOOD }, [{ name: 'inner.zip', data: inner }, { name: 'sub/Another.ZIP', data: inner }]));
    expect(r.json.import.counts).toMatchObject({ files: 3, new: 1, skipped: 2 });
    expect(r.json.import.reasons).toEqual([{ reason: 'not_a_note', count: 2 }]);
    expect(staged(r.json.import.id)).toEqual(['Good.md']);
  });
  it('a file that is not a zip, or a damaged one, is 422 bad_zip', async () => {
    const r = await uploadZip(ana, api, Buffer.from('this is not a zip file at all, just text'));
    expect(r.status).toBe(422); expect(r.json.error.code).toBe('bad_zip');
    const z = zipOf({ 'a.md': '# a\n', 'b.md': '# b\n' });
    expect((await uploadZip(ana, api, z.subarray(0, z.length - 30))).status).toBe(422);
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
  it('the multipart limits: too many parts (413), a long field value, too many fields, a body that is not multipart', async () => {
    const flood = await postMultipart(ana, api, '/api/imports', Array.from({ length: 5100 }, (_, i) => ({ name: `part${i}`, filename: `x${i}.md`, data: 'x' })));
    expect(flood.status).toBe(413);
    const longField = await postMultipart(ana, api, '/api/imports', [{ name: 'place', data: 'x'.repeat(5000) }, { name: 'zip', filename: 'a.zip', data: zipOf(GOOD) }]);
    expect(longField.status).toBe(400);
    const manyFields = await postMultipart(ana, api, '/api/imports', [...Array.from({ length: 12 }, (_, i) => ({ name: `f${i}`, data: 'v' })), { name: 'zip', filename: 'a.zip', data: zipOf(GOOD) }]);
    expect(manyFields.status).toBe(400);
    const json = await ana.post('/api/imports', {});
    expect(json.status).toBe(415);
    expect((await postMultipart(ana, api, '/api/imports', [{ name: 'zip', filename: 'a.zip', data: zipOf(GOOD) }, { name: 'zip', filename: 'b.zip', data: zipOf(GOOD) }])).status).toBe(400);
    expect((await postMultipart(ana, api, '/api/imports', [{ name: 'zip', filename: 'a.zip', data: zipOf(GOOD) }, { name: 'files', filename: 'b.md', data: '# b' }])).status).toBe(400);
    expect((await postMultipart(ana, api, '/api/imports', [{ name: 'files', filename: 'b.md', data: '# b' }, { name: 'zip', filename: 'a.zip', data: zipOf(GOOD) }])).status).toBe(400);
    // no failed upload left anything behind:
    const dirs = readdirSync(dir);
    const live = (await db.admin.query("select id from nyx.imports where state in ('uploading', 'previewed', 'committing')")).rows.map((r) => r.id);
    expect(dirs.filter((d) => !live.includes(d))).toEqual([]);
  });
  it('a slow upload is dropped after the idle time (408) and its files are removed', async () => {
    const s = await small({ idleMs: 400 });
    try {
      const port = Number(new URL(s.a.base).port);
      const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${s.c.cookie}\r\norigin: ${s.a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: 5000\r\n\r\n`;
      const first = `--ZZ\r\ncontent-disposition: form-data; name="files"; filename="Slow.md"\r\n\r\n# Slow\r\n`;
      const r = await rawExchange(port, [{ data: head + first }, { data: 'more', after: 1500 }], 4000);
      expect(r.status).toBe(408);
      expect(r.text).toContain('upload_stalled');
      expect(readdirSync(s.d)).toEqual([]);
      // a client that keeps sending, slowly but inside the idle time, is not dropped
      const body = multipart([{ name: 'files', filename: 'Steady.md', data: '# Steady\n' }], 'ZZ').body;
      const h2 = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${s.c.cookie}\r\norigin: ${s.a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`;
      const slices = [h2, ...Array.from({ length: Math.ceil(body.length / 40) }, (_, i) => body.subarray(i * 40, i * 40 + 40))];
      const ok = await rawExchange(port, slices.map((d, i) => ({ data: d as Buffer | string, after: i ? 60 : 0 })), 6000);
      expect(ok.status).toBe(201);
    } finally { await s.a.close(); }
  });
});

describe('a client that hangs up', () => {
  it('leaves nothing behind: the staged files are removed and the run is marked failed', async () => {
    const s = await small({});
    try {
      const port = Number(new URL(s.a.base).port);
      const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${s.c.cookie}\r\norigin: ${s.a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: 100000\r\n\r\n`;
      const first = `--ZZ\r\ncontent-disposition: form-data; name="files"; filename="Half.md"\r\n\r\n# Half\r\n` + 'x'.repeat(5000);
      await new Promise<void>((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => { sock.write(head + first); setTimeout(() => { sock.destroy(); resolve(); }, 300); });
        sock.on('error', () => {});
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(readdirSync(s.d)).toEqual([]);
      expect((await db.admin.query("select state from nyx.imports where user_id = $1 order by created_at desc limit 1", [w.ana])).rows[0].state).toBe('failed');
    } finally { await s.a.close(); }
  });
});

describe('uploads at once in one server', () => {
  it('more than the limit at the same time are told to wait (503 busy); a finished one makes room', async () => {
    const d = scratch();
    const a = await startApi(db, { imports: { dir: d, maxActive: 2, maxPersonBytes: 1e12, limits: { idleMs: 60_000 } } });
    const socks: net.Socket[] = [];
    try {
      const c = await new Client(a).signIn('ana');
      const port = Number(new URL(a.base).port);
      const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${c.cookie}\r\norigin: ${a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: 100000\r\n\r\n--ZZ\r\ncontent-disposition: form-data; name="files"; filename="A.md"\r\n\r\n# A`;
      for (let i = 0; i < 2; i++) await new Promise<void>((r) => { const s = net.connect(port, '127.0.0.1', () => { s.write(head); setTimeout(r, 150); }); s.on('error', () => {}); socks.push(s); });
      const third = await uploadZip(c, a, zipOf(GOOD));
      expect(third.status).toBe(503); expect(third.json.error.code).toBe('busy');
      socks.forEach((s) => s.destroy());
      await new Promise((r) => setTimeout(r, 400));
      expect((await uploadZip(c, a, zipOf(GOOD))).status).toBe(201);
    } finally { socks.forEach((s) => s.destroy()); await a.close(); }
  });
});

describe('the five-per-person limit holds under parallel uploads', () => {
  it('twelve at once from one person: five become previews, the rest are told 429, and five rows exist', async () => {
    const s = await small({});
    const d2 = scratch();
    const a = await startApi(db, { imports: { dir: d2, maxActive: 50, maxPersonBytes: 1e12, maxStagedBytes: 1e12 } });
    try {
      const c = await new Client(a).signIn('cleo');
      const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => uploadZip(c, a, zipOf({ [`P${i}.md`]: `# P${i}\n` }))));
      const codes = rs.map((r) => r.status).sort();
      expect(codes.filter((x) => x === 201)).toHaveLength(5);
      expect(codes.filter((x) => x === 429)).toHaveLength(7);
      expect((await db.admin.query("select count(*)::int n from nyx.imports where user_id = $1 and state in ('uploading','previewed')", [w.cleo])).rows[0].n).toBe(5);
      expect(readdirSync(d2)).toHaveLength(5);
    } finally { await a.close(); await s.a.close(); }
  });
});

describe('the per-person count is taken under a lock on the person', () => {
  it('while another transaction holds that person\'s lock, an upload waits and makes no row; when it lets go the upload goes on', async () => {
    const uid = (await db.admin.query("insert into nyx.users (handle, display_name) values ('eve', 'Eve') returning id")).rows[0].id;
    const eve = await new Client(api).signIn('eve');
    const holder = await db.admin.connect();
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 7002))', [uid]);
      let done = false;
      const p = uploadZip(eve, api, zipOf(GOOD)).then((r) => { done = true; return r; });
      await new Promise((r) => setTimeout(r, 600));
      expect(done).toBe(false);
      expect((await db.admin.query('select count(*)::int n from nyx.imports where user_id = $1', [uid])).rows[0].n).toBe(0);
      await holder.query('commit');
      expect((await p).status).toBe(201);
    } finally { holder.release(); }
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

describe('the upload ends cleanly: timers, reading the zip, nothing written after the answer', () => {
  const bigZip = () => zipOf(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`d${i % 30}/n${i}.md`, `# Note ${i}\nbody\n`])));
  it('the idle timer stops when the body has arrived: a slow reading of the zip is not a stall', async () => {
    const s = await small({ idleMs: 40, extractMs: 60_000 });
    try {
      const r = await uploadZip(s.c, s.a, bigZip());
      expect(r.status).toBe(201); expect(r.json.import.counts.files).toBe(3000);
    } finally { await s.a.close(); }
  });
  it('reading a zip has its own time limit (408), and once the answer is given nothing more is written', async () => {
    const s = await small({ extractMs: 15 });
    try {
      const r = await uploadZip(s.c, s.a, bigZip());
      expect(r.status).toBe(408); expect(r.json.error.code).toBe('upload_too_slow');
      const left = readdirSync(s.d);
      await new Promise((x) => setTimeout(x, 700));
      expect(readdirSync(s.d)).toEqual(left); // no folder came back, nothing changed
      expect(left).toEqual([]);
    } finally { await s.a.close(); }
  });
  it('a body that arrives steadily but takes too long in all is dropped (408)', async () => {
    const s = await small({ totalMs: 500, idleMs: 60_000 });
    try {
      const port = Number(new URL(s.a.base).port);
      const m = multipart([{ name: 'files', filename: 'Slow.md', data: '# Slow\n' + 'x'.repeat(2000) }], 'ZZ').body;
      const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${s.c.cookie}\r\norigin: ${s.a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: ${m.length}\r\n\r\n`;
      const slices = [head, ...Array.from({ length: 40 }, (_, i) => m.subarray(i * 60, i * 60 + 60))];
      const r = await rawExchange(port, slices.map((d, i) => ({ data: d as Buffer | string, after: i ? 100 : 0 })), 6000);
      expect(r.status).toBe(408); expect(r.text).toContain('upload_too_slow');
      expect(readdirSync(s.d)).toEqual([]);
    } finally { await s.a.close(); }
  });
});

describe('where files wait, and how much', () => {
  it('the default folder is data/imports in the image (production) and outside the repo everywhere else; both are kept out of git and out of images', () => {
    const was = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(new ImportService(db.app).dir.endsWith('/data/imports')).toBe(true);
      process.env.NODE_ENV = 'test';
      const d = new ImportService(db.app).dir;
      const repo = fileURLToPath(new URL('..', import.meta.url));
      expect(d.startsWith(repo)).toBe(false);
    } finally { if (was === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = was; }
    const git = spawnSync('git', ['check-ignore', 'data/imports/x.md'], { cwd: fileURLToPath(new URL('..', import.meta.url)) });
    expect(git.status).toBe(0);
    expect(readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8').split('\n')).toContain('data/imports');
  });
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
  it('the server holds at most so many staged bytes: one more upload is told to wait (503) until room is made', async () => {
    const s = await small({ maxBytes: 1_000_000 }).then(async (x) => { await x.a.close(); return x; });
    const d = scratch();
    const a = await startApi(db, { imports: { dir: d, limits: { maxBytes: 1_000_000 }, maxStagedBytes: 1_300_000 } });
    try {
      const c = await new Client(a).signIn('ben');
      const big = zipOf({ 'Big note.md': Array.from({ length: 30_000 }, (_, i) => `line ${i} ${(i * 7919) % 100003}\n`).join('') });
      const first = await uploadZip(c, a, big);
      expect(first.status).toBe(201);
      const second = await uploadZip(c, a, zipOf(GOOD));
      expect(second.status).toBe(503); expect(second.json.error.code).toBe('busy');
      await c.del(`/api/imports/${first.json.import.id}`);
      expect((await uploadZip(c, a, zipOf(GOOD))).status).toBe(201);
    } finally { await a.close(); void s; }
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
  it('the server-wide total is a running count: it is read from the disk once, then follows each import', async () => {
    const d = scratch();
    const svc = new ImportService(db.app, { dir: d });
    mkdirSync(join(d, 'cccccccc-0000-4000-8000-000000000001', 'files'), { recursive: true });
    writeFileSync(join(d, 'cccccccc-0000-4000-8000-000000000001', 'files', 'a.md'), 'x'.repeat(1234));
    const a = await startApi(db, { imports: { dir: d } });
    try {
      const c = await new Client(a).signIn('ben');
      await uploadZip(c, a, zipOf(GOOD)); // the first use starts the count from what is on disk
      expect(a.srv.imports.stagedNow().bytes).toBeGreaterThanOrEqual(1234);
      expect(a.srv.imports.stagedNow().imports).toBe(2);
    } finally { await a.close(); void svc; }
  });
});

describe('one person\'s share is one budget, also for what a zip unpacks to and for uploads in parallel', () => {
  it('a zip that would unpack past the person\'s share is refused (413), though the server has room', async () => {
    const s = await small({ maxBytes: 150_000 }).then(async (x) => { await x.a.close(); return x; });
    const d = scratch();
    const a = await startApi(db, { imports: { dir: d, limits: { maxBytes: 150_000 }, maxPersonBytes: 300_000, maxStagedBytes: 1e12 } });
    try {
      const c = await new Client(a).signIn('ben');
      const notes = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`n${n}.md`, Array.from({ length: 2_500 }, (_, i) => `line ${i} ${(i * 7919 + n * 31) % 100003}\n`).join('')]));
      const zip = zipOf(notes);
      expect(zip.length).toBeLessThan(150_000);
      const r = await uploadZip(c, a, zip);
      expect(r.status).toBe(413); expect(r.json.error.code).toBe('too_large');
      expect(readdirSync(d)).toEqual([]);
    } finally { await a.close(); void s; }
  });
  it('two uploads by one person at the same moment share one budget: the second is told 429 while the first holds it', async () => {
    const d = scratch();
    const a = await startApi(db, { imports: { dir: d, limits: { maxBytes: 100_000, idleMs: 60_000 }, maxPersonBytes: 150_000, maxStagedBytes: 1e12 } });
    const socks: net.Socket[] = [];
    try {
      const c = await new Client(a).signIn('cleo');
      await db.admin.query("update nyx.imports set state = 'cancelled' where user_id = $1", [w.cleo]);
      const port = Number(new URL(a.base).port);
      const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${c.cookie}\r\norigin: ${a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: 100000\r\n\r\n--ZZ\r\ncontent-disposition: form-data; name="files"; filename="A.md"\r\n\r\n# A`;
      await new Promise<void>((r) => { const s2 = net.connect(port, '127.0.0.1', () => { s2.write(head); setTimeout(r, 200); }); s2.on('error', () => {}); socks.push(s2); });
      const second = await uploadZip(c, a, zipOf(GOOD));
      expect(second.status).toBe(429); expect(second.json.error.code).toBe('too_much_staged');
      socks.forEach((x) => x.destroy());
      await new Promise((r) => setTimeout(r, 500));
      expect((await uploadZip(c, a, zipOf(GOOD))).status).toBe(201); // the budget came back when the first ended
    } finally { socks.forEach((x) => x.destroy()); await a.close(); }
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
