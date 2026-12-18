// Refused notes (they looked like passwords or keys): where the secrets are is shown in words only, a blanked copy is kept instead of the original,
// and the person may release a note with its secrets removed. A blanked page must never hold a secret.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client, startApi, type Api } from './api-helpers.ts';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { cleanScratch, scratch, uploadZip, zipOf } from './import-helpers.ts';
import { BLANK_MARK, blankSecrets } from '../src/import/blank.ts';
import { detectSecrets } from '../src/import/secrets.ts';
import { newCounts } from '../src/import/common.ts';
import { blankOffThread, checkKey } from '../src/import/plan.ts';

// every value below is invented; none is a real credential
const V = { wifi: 'hunter22xyz9', db: 's3cretpass9', api: 'sk' + '-abcdefghijklmnopqrstuvwxyz0123', tbl: 'tablepw77x', key: 'MIIEowIBAAKCAQEAinvented0000' };
const LINES = {
  wifiLine: 'Wifi password: ' + V.wifi, near: 'The router is in the hall.',
  apiLine: 'use ' + V.api + ' for the api', dbLine: 'conn postgres://admin:' + V.db + '@db.example.com/app',
};
const NOTES: Record<string, string> = {
  'Wifi.md': `# Wifi\n${LINES.near}\n${LINES.wifiLine}\nEnjoy the stay.\n`,
  'Deploy.md': `# Deploy\n${LINES.apiLine}\n${LINES.dbLine}\n`,
  'Keys.md': `# Keys\nbefore the key\n-----BEGIN RSA PRIV${''}ATE KEY-----\n${V.key}\nabcdefg\n-----END RSA PRIVATE KEY-----\nafter the key\n`,
  'Table.md': `# Table\n| Service | Password |\n|---|---|\n| Webmail | ${V.tbl} |\n`,
  'Plain.md': '# Plain\nnothing to see\n',
};
const VALUES = Object.values(V);
const SPOTS: Record<string, { line: number | null; kind: string }[]> = {
  'Wifi.md': [{ line: 3, kind: 'password line' }],
  'Deploy.md': [{ line: 2, kind: 'API key' }, { line: 3, kind: 'password in a web address' }],
  'Keys.md': [{ line: 3, kind: 'private key block' }],
  'Table.md': [{ line: 4, kind: 'password line' }],
};

let db: TestDb; let w: World; let api: Api; let dir: string; let ana: Client; let ben: Client;
const logs: string[] = []; const errs: string[] = []; const origErr = console.error;
beforeAll(async () => {
  db = await createTestDb(); w = await seedWorld(db); dir = scratch();
  api = await startApi(db, { imports: { dir }, log: (l) => logs.push(JSON.stringify(l)) });
  ana = await new Client(api).signIn('ana'); ben = await new Client(api).signIn('ben');
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(' ')); };
});
afterAll(async () => { console.error = origErr; await api.close(); cleanScratch(); await db.drop(); });

const walk = (d: string, rel = ''): string[] => !existsSync(d) ? [] : readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]));
const upload = async (c = ana, files: Record<string, string> = NOTES) => (await uploadZip(c, api, zipOf(files))).json.import;
const refusedItems = async (c: Client, id: string) => (await c.get(`/api/imports/${id}/items?action=refused`)).json.items as { path: string; secret: { line: number | null; kind: string }[]; reason: string }[];
const pagesOf = async (uid: string) => (await db.admin.query("select title, body, source_id from nyx.pages where owner_user = $1 and source_kind = 'wiki' order by source_id", [uid])).rows;
const onlyValues = (s: string, what: string) => { for (const v of VALUES) expect(s, `${what} holds ${v.slice(0, 4)}...`).not.toContain(v); };
/** In an answer, a log or a row: neither a value nor the text of any line of a refused note. */
const noValues = (s: string, what: string) => { onlyValues(s, what); expect(s, what).not.toContain(LINES.near); expect(s, what).not.toContain('Enjoy the stay'); expect(s, what).not.toContain('before the key'); };

describe('where the secrets are: words and line numbers only', () => {
  it('a refused item carries secret: [{ line, kind }] and nothing else; no value or line text is in items, logs, audit or errors', async () => {
    const imp = await upload();
    expect(imp.counts).toMatchObject({ new: 1, refused: 4 });
    const items = await refusedItems(ana, imp.id);
    expect(items.map((i) => [i.path, i.secret])).toEqual(Object.entries(SPOTS).sort(([a], [b]) => (a < b ? -1 : 1)));
    for (const i of items) for (const s of i.secret) expect(Object.keys(s).sort()).toEqual(['kind', 'line']);
    const all = await ana.get(`/api/imports/${imp.id}/items`);
    noValues(JSON.stringify(all.json) + JSON.stringify(imp), 'items');
    // an error answer names only the paths asked about
    const bad = await ana.post(`/api/imports/${imp.id}/release`, { paths: ['Nope.md', 'Plain.md'] });
    noValues(bad.text, 'the 422');
    noValues(logs.join('\n') + errs.join('\n'), 'logs');
    noValues(JSON.stringify((await db.admin.query('select * from nyx.audit_log')).rows), 'audit');
    noValues(JSON.stringify((await db.admin.query('select summary, items from nyx.imports where id = $1', [imp.id])).rows).replace(/Wifi\.md|Deploy\.md/g, ''), 'the import row');
    await ana.del(`/api/imports/${imp.id}`);
  });
});

describe('the blanked copy', () => {
  it('holds no secret (the detector says so), keeps the rest of each line, and replaces a whole key block; no original is left on disk', async () => {
    const imp = await upload();
    const staged = walk(join(dir, imp.id));
    expect(staged.sort()).toEqual(['blanked/Deploy.md', 'blanked/Keys.md', 'blanked/Table.md', 'blanked/Wifi.md', 'files/Plain.md']);
    for (const f of staged) { const t = readFileSync(join(dir, imp.id, f), 'utf8'); onlyValues(t, f); expect(detectSecrets(t), f).toEqual([]); }
    const b = (n: string) => readFileSync(join(dir, imp.id, 'blanked', n), 'utf8');
    expect(b('Wifi.md')).toBe(`# Wifi\n${LINES.near}\nWifi password: ${BLANK_MARK}\nEnjoy the stay.\n`);
    expect(b('Deploy.md')).toBe(`# Deploy\nuse ${BLANK_MARK} for the api\nconn postgres://admin:${BLANK_MARK}@db.example.com/app\n`);
    expect(b('Keys.md')).toBe(`# Keys\nbefore the key\n${BLANK_MARK}\nafter the key\n`);
    expect(b('Table.md')).toContain(`| Webmail | ${BLANK_MARK} |`);
    for (const f of walk(dir).filter((x) => x.includes('/blanked/'))) expect(statSync(join(dir, f)).mode & 0o077).toBe(0);
    await ana.del(`/api/imports/${imp.id}`);
  });
  it('the marker is not itself a secret, but a real value stuck to it is still found', () => {
    expect(detectSecrets(`password: ${BLANK_MARK}`)).toEqual([]);
    expect(detectSecrets(`password: ${BLANK_MARK}hunter22xyz9`)).not.toEqual([]);
    expect(detectSecrets(`password: ${BLANK_MARK.replace('removed', 'kept')}`)).not.toEqual([]);
    expect(detectSecrets(`password: ${BLANK_MARK} hunter22xyz9`)).not.toEqual([]); // a second value after it is a secret too
  });
  it('line endings, other values on the same line, a heading and its value, and many secrets in one file', () => {
    const r = blankSecrets('a\r\nWifi password: hunter22xyz9\r\nb\r\n');
    expect(r.text).toBe(`a\r\nWifi password: ${BLANK_MARK}\r\nb\r\n`);
    const two = blankSecrets(`token: ${V.api} and password: aaa1bbb2cc\n`);
    expect(two.text).not.toBeNull(); expect(detectSecrets(two.text!)).toEqual([]); expect(two.text).not.toContain('aaa1bbb2cc');
    const head = blankSecrets('## Password\n\nhunter22xyz9\n\nnext\n');
    expect(head.text).toBe(`## Password\n\n${BLANK_MARK}\n\nnext\n`); expect(head.found).toEqual([{ line: 3, kind: 'password line' }]);
    const many = blankSecrets(Array.from({ length: 300 }, (_, i) => `row ${i}\npassword: pw${i}x9Zq${i}\n`).join(''));
    expect(many.text).not.toBeNull(); expect(detectSecrets(many.text!)).toEqual([]); expect(many.text).not.toMatch(/pw\d+x9Zq/);
    expect(many.found.length).toBeLessThanOrEqual(200); expect(many.found[0]).toEqual({ line: 2, kind: 'password line' });
  });
  it('the word that says "password" is never the thing removed: the value is', () => {
    const r = blankSecrets('Pass: 123456\nlogin password hunter22xyz9 ok\napi_key = Zq7x9Lm2Pw4Rt8Yv3Bn6Kd1Hs5Jf0Gc\n');
    expect(r.text).not.toBeNull();
    expect(r.text).not.toContain('123456'); expect(r.text).not.toContain('Zq7x9Lm2Pw4Rt8Yv3Bn6Kd1Hs5Jf0Gc');
    expect(r.text).toContain('Pass:'); expect(r.text).toContain('api_key =');
    // the same word twice: taking away "password" would also make the detector quiet, and leave both values
    const twice = blankSecrets('password: hunter22xyz9 hunter22xyz9\n');
    expect(twice.text).not.toBeNull(); expect(twice.text).not.toContain('hunter22xyz9'); expect(detectSecrets(twice.text!)).toEqual([]);
  });
});

describe('releasing refused notes', () => {
  it('moves them to new with the reason secret_blanked, counts follow, twice is a no-op, wrong paths are 422, and the commit imports the blanked text', async () => {
    const who = await new Client(api).signIn('cleo');
    const imp = await upload(who);
    const before = imp.counts;
    const r1 = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md', 'Keys.md'] });
    expect(r1.status).toBe(200);
    const run = r1.json.import;
    expect(run.counts).toMatchObject({ new: before.new + 2, refused: before.refused - 2, files: before.files });
    expect(run.reasons.find((x: any) => x.reason === 'secret_blanked')).toEqual({ reason: 'secret_blanked', count: 2 });
    expect(run.reasons.find((x: any) => x.reason === 'secret')).toEqual({ reason: 'secret', count: 2 });
    const newItems = (await who.get(`/api/imports/${imp.id}/items?action=new`)).json.items;
    expect(newItems.filter((i: any) => i.reason === 'secret_blanked').map((i: any) => i.path)).toEqual(['Keys.md', 'Wifi.md']);
    expect(newItems.find((i: any) => i.path === 'Wifi.md')).toMatchObject({ title: 'Wifi', action: 'new', secret: SPOTS['Wifi.md'] });
    // asking again changes nothing
    const r2 = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md'] });
    expect(r2.status).toBe(200); expect(r2.json.import.counts).toEqual(run.counts);
    // wrong paths: unknown, not refused, not a string; the answer lists them and changes nothing
    const bad = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Deploy.md', 'Plain.md', 'Nope.md'] });
    expect(bad.status).toBe(422); expect(bad.json.error.code).toBe('cannot_release'); expect(bad.json.error.paths.sort()).toEqual(['Nope.md', 'Plain.md']);
    expect((await who.get(`/api/imports/${imp.id}`)).json.import.counts).toEqual(run.counts);
    expect((await who.post(`/api/imports/${imp.id}/release`, { paths: [] })).status).toBe(422);
    expect((await who.post(`/api/imports/${imp.id}/release`, { paths: [5] })).status).toBe(422);
    expect((await who.post(`/api/imports/${imp.id}/release`, {})).status).toBe(422);
    // another person cannot
    expect((await ben.post(`/api/imports/${imp.id}/release`, { paths: ['Deploy.md'] })).status).toBe(404);
    // the commit imports the blanked text, and only what was released
    const done = (await who.post(`/api/imports/${imp.id}/commit`)).json.import;
    expect(done.result).toMatchObject({ created: before.new + 2, refused: before.refused - 2 });
    const rows = await pagesOf((await db.admin.query("select id from nyx.users where handle = 'cleo'")).rows[0].id);
    expect(rows.map((p) => p.source_id)).toEqual(['upload/Keys.md', 'upload/Plain.md', 'upload/Wifi.md']);
    const wifi = rows.find((p) => p.source_id === 'upload/Wifi.md')!;
    expect(wifi.body).toBe(`# Wifi\n${LINES.near}\nWifi password: ${BLANK_MARK}\nEnjoy the stay.\n`);
    for (const p of rows) { onlyValues(p.body, p.source_id); expect(detectSecrets(p.body), p.source_id).toEqual([]); }
    // a released run is no longer previewed: release is 409, as for a commit
    expect((await who.post(`/api/imports/${imp.id}/release`, { paths: ['Deploy.md'] })).status).toBe(409);
  });
  it('a note refused only for its name is released as it is, and its page is imported; a second import of it is "same"', async () => {
    const who = await new Client(api).signIn('ben');
    const files = { 'passwords.md': '# Pantry list\nflour and sugar\n', 'Other.md': '# Other\nx\n' };
    const imp = await upload(who, files);
    expect(imp.counts).toMatchObject({ refused: 1, new: 1 });
    expect((await refusedItems(who, imp.id))[0].secret).toEqual([{ line: null, kind: 'file name that says it holds secrets' }]);
    expect((await who.post(`/api/imports/${imp.id}/release`, { paths: ['passwords.md'] })).json.import.counts).toMatchObject({ refused: 0, new: 2 });
    expect((await who.post(`/api/imports/${imp.id}/commit`)).json.import.result).toMatchObject({ created: 2, refused: 0 });
    expect((await pagesOf(w.ben)).map((p) => p.title)).toContain('Pantry list');
    const again = await upload(who, files);
    const rel = (await who.post(`/api/imports/${again.id}/release`, { paths: ['passwords.md'] })).json.import;
    expect((await who.get(`/api/imports/${again.id}/items?action=same`)).json.items.map((i: any) => [i.path, i.reason]).sort()).toEqual([['Other.md', null], ['passwords.md', 'secret_blanked']]);
    expect(rel.counts).toMatchObject({ same: 2, new: 0, refused: 0 });
    await who.del(`/api/imports/${again.id}`);
  });
  it('a note released and then edited on disk to hold a secret again is not imported (the commit checks it once more)', async () => {
    const who = await new Client(api).signIn('ana');
    const imp = await upload(who, { 'Wifi.md': NOTES['Wifi.md'], 'Plain.md': NOTES['Plain.md'] });
    await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md'] });
    const f = join(dir, imp.id, 'files', 'Wifi.md');
    expect(readFileSync(f, 'utf8')).toContain(BLANK_MARK);
    (await import('node:fs')).writeFileSync(f, `# Wifi\npassword: ${V.wifi}\n`);
    const done = (await who.post(`/api/imports/${imp.id}/commit`)).json.import;
    const rows = await pagesOf(w.ana);
    expect(rows.map((p) => p.source_id)).not.toContain('upload/Wifi.md');
    expect(JSON.stringify(rows)).not.toContain(V.wifi);
    expect(done.state).toBe('done');
  });
});

describe('a refused note that is also too big', () => {
  it('can be released, and then says what it is: too big, not imported', async () => {
    const who = await new Client(api).signIn('ben');
    const big = Array.from({ length: 40_000 }, (_, i) => `line ${i} ${(i * 7919) % 100003}`).join('\n');
    const imp = await upload(who, { 'Huge.md': `# Huge\npassword: ${V.wifi}\n${big}\n`, 'Small.md': '# Small\nx\n' });
    expect(imp.counts).toMatchObject({ refused: 1 });
    const rel = (await who.post(`/api/imports/${imp.id}/release`, { paths: ['Huge.md'] })).json.import;
    expect(rel.counts).toMatchObject({ refused: 0, skipped: 1 });
    expect((await who.get(`/api/imports/${imp.id}/items?action=skipped`)).json.items.map((i: any) => [i.path, i.reason])).toEqual([['Huge.md', 'too_big']]);
    await who.del(`/api/imports/${imp.id}`);
  });
});

describe('when the secrets cannot be taken out', () => {
  it('the file stays refused, with the kind "still looks secret after blanking", nothing is kept on disk, and release says 422', async () => {
    const d2 = scratch();
    const a2 = await startApi(db, { imports: { dir: d2, blankBudgetMs: 0 } });
    try {
      const c = await new Client(a2).signIn('ana');
      const imp = (await uploadZip(c, a2, zipOf(NOTES))).json.import;
      const items = (await c.get(`/api/imports/${imp.id}/items?action=refused`)).json.items;
      expect(items.length).toBe(4);
      for (const i of items) expect(i.secret.at(-1)).toEqual({ line: null, kind: 'still looks secret after blanking' });
      expect(walk(join(d2, imp.id))).toEqual(['files/Plain.md']); // no original, no blanked copy
      const r = await c.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md'] });
      expect(r.status).toBe(422); expect(r.json.error.paths).toEqual(['Wifi.md']);
      expect((await c.get(`/api/imports/${imp.id}`)).json.import.counts).toMatchObject({ refused: 4 });
      noValues(JSON.stringify(items) + r.text, 'answers');
    } finally { await a2.close(); }
  });
  it('blankSecrets itself: out of time gives no text; a text the detector still objects to is never returned', () => {
    const r = blankSecrets(NOTES['Wifi.md'], { budgetMs: 0 });
    expect(r.text).toBeNull(); expect(r.found.at(-1)).toEqual({ line: null, kind: 'still looks secret after blanking' });
    for (const t of Object.values(NOTES)) { const x = blankSecrets(t); if (x.text !== null) expect(detectSecrets(x.text)).toEqual([]); }
  });
});

describe('through Claude (MCP)', () => {
  it('status shows kinds and line numbers in words; release works with the same rules; no value is in any answer', async () => {
    const who = await new Client(api).signIn('dora').catch(async () => { await db.admin.query("insert into nyx.users (handle, display_name) values ('dora', 'Dora')"); return new Client(api).signIn('dora'); });
    const imp = await upload(who);
    const token = (await (await fetch(`${api.base}/dev/token?user=dora`)).json()).token as string;
    const c = new McpClient({ name: 'nyx-test', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const call = async (name: string, args: Record<string, unknown>) => { const r: any = await c.callTool({ name, arguments: args }); return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError }; };
      const status = await call('nyx_import_status', { import_id: imp.id });
      expect(status.text).toContain('- Wifi.md (looks like it holds a password or key: line 3 password line)');
      expect(status.text).toContain('- Deploy.md (looks like it holds a password or key: line 2 API key, line 3 password in a web address)');
      expect(status.text).toContain('nyx_import_release');
      noValues(status.text, 'status');
      const bad = await call('nyx_import_release', { import_id: imp.id, paths: ['Plain.md'] });
      expect(bad.isError).toBe(true); expect(bad.text).toContain('Plain.md'); noValues(bad.text, 'error');
      const ok = await call('nyx_import_release', { import_id: imp.id, paths: ['Wifi.md', 'Deploy.md'] });
      expect(ok.isError).toBe(false); expect(ok.text).toContain('2 still refused'); noValues(ok.text, 'release');
      expect((await call('nyx_import_release', { import_id: imp.id, paths: ['Wifi.md'] })).isError).toBe(false); // twice
      const after = await call('nyx_import_status', { import_id: imp.id });
      expect(after.text).toContain('imported with the secret parts removed'); noValues(after.text, 'status after');
      const committed = await call('nyx_import_commit', { import_id: imp.id });
      expect(committed.isError).toBe(false);
      const rows = await pagesOf((await db.admin.query("select id from nyx.users where handle = 'dora'")).rows[0].id);
      expect(rows.map((p) => p.source_id)).toEqual(['upload/Deploy.md', 'upload/Plain.md', 'upload/Wifi.md']);
      // another person's Claude cannot release it
      const ben2 = await (await fetch(`${api.base}/dev/token?user=ben`)).json();
      const c2 = new McpClient({ name: 'nyx-test', version: '0' });
      await c2.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${ben2.token}` } } }));
      const r: any = await c2.callTool({ name: 'nyx_import_release', arguments: { import_id: imp.id, paths: ['Keys.md'] } });
      expect(r.isError).toBe(true); await c2.close();
    } finally { await c.close(); }
  });
});

describe('a mixed release (run sheet rows 16 and 17): what can be released is, and the rest are named with why', () => {
  const TOK = 'sk' + '-RRRRRRRRRRRRRRRRRRRRRRRRRR0123';
  const NAMED = `Deploy ${TOK}.md`;
  // a couple of hundred secret lines: with the dev budget of 1 ms the blanking always gives up, so the file stays "still looks secret"
  const LONG = '# Long\n' + Array.from({ length: 200 }, (_, i) => `password: inv${(i * 7919) % 100003}ented${i}x`).join('\n') + '\n';
  const FILES = { 'Wifi.md': NOTES['Wifi.md'], [NAMED]: '# Deploy\nnothing secret here\n', 'Long.md': LONG, 'Plain.md': NOTES['Plain.md'] };
  const uploadMixed = async (c: Client) => {
    const old = process.env.NYX_IMPORT_BLANK_BUDGET_MS;
    process.env.NYX_IMPORT_BLANK_BUDGET_MS = '1';
    try { return await upload(c, FILES); } finally { if (old === undefined) delete process.env.NYX_IMPORT_BLANK_BUDGET_MS; else process.env.NYX_IMPORT_BLANK_BUDGET_MS = old; }
  };
  const mcp = async (handle: string) => {
    const token = (await (await fetch(`${api.base}/dev/token?user=${handle}`)).json()).token as string;
    const c = new McpClient({ name: 'nyx-test', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown>) => { const r: any = await c.callTool({ name, arguments: args }); return { text: (r.content?.[0]?.text ?? '') as string, isError: !!r.isError }; };
    return { c, call };
  };

  it('the upload holds one releasable, one with a secret in its name and one still secret', async () => {
    const who = await person('gus');
    const imp = await uploadMixed(who);
    const items = await refusedItems(who, imp.id);
    expect(Object.fromEntries(items.map((i) => [i.path, i.secret.at(-1)!.kind]))).toEqual({ 'Long.md': 'still looks secret after blanking', [NAMED]: 'secret in the file name', 'Wifi.md': 'password line' });
    await who.del(`/api/imports/${imp.id}`);
  });

  it('nyx_import_status marks each refused file; nyx_import_release releases exactly the first and names the other two; all bad is an error', async () => {
    const who = await person('hal');
    const imp = await uploadMixed(who);
    const { c, call } = await mcp('hal');
    try {
      const status = await call('nyx_import_status', { import_id: imp.id });
      expect(status.isError).toBe(false);
      const line = (p: string) => status.text.split('\n').find((l) => l.startsWith(`- ${p} (`));
      expect(line('Wifi.md')).toMatch(/\[can be brought in blanked\]$/);
      expect(line(NAMED)).toMatch(/\[can't: rename it\]$/);
      expect(line('Long.md')).toMatch(/\[can't: still secret\]$/);
      expect(status.text).toContain('Refused files marked "can be brought in blanked"');
      noValues(status.text, 'status');

      const mixed = await call('nyx_import_release', { import_id: imp.id, paths: ['Wifi.md', NAMED, 'Long.md'] });
      expect(mixed.isError).toBe(false);
      expect(mixed.text).toContain('Released 1 file.');
      expect(mixed.text).toContain('2 still refused');
      expect(mixed.text).toContain('Released:\n- Wifi.md\nNot released:');
      expect(mixed.text).toContain(`- ${NAMED}: can't: the file name looks secret, rename it`);
      expect(mixed.text).toContain("- Long.md: can't: still looks secret after blanking");
      noValues(mixed.text, 'release');
      const newItems = (await who.get(`/api/imports/${imp.id}/items?action=new`)).json.items;
      expect(newItems.filter((i: any) => i.reason === 'secret_blanked').map((i: any) => i.path)).toEqual(['Wifi.md']);
      expect((await refusedItems(who, imp.id)).map((i) => i.path).sort()).toEqual(['Long.md', NAMED].sort());

      // nothing in the call can be released: an error that names each one
      const bad = await call('nyx_import_release', { import_id: imp.id, paths: [NAMED, 'Long.md', 'Plain.md'] });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain('None of those files could be released.');
      expect(bad.text).toContain(`- ${NAMED}: can't: the file name looks secret, rename it`);
      expect(bad.text).toContain("- Long.md: can't: still looks secret after blanking");
      expect(bad.text).toContain("- Plain.md: can't: not a held-back file of this import");
      // one already released with bad ones: not an error (it is in), the bad ones are named
      const again = await call('nyx_import_release', { import_id: imp.id, paths: ['Wifi.md', 'Long.md'] });
      expect(again.isError).toBe(false); expect(again.text).toContain("- Long.md: can't: still looks secret after blanking");
      const after = await call('nyx_import_status', { import_id: imp.id });
      expect(after.text.split('\n').find((l) => l.startsWith('- Wifi.md ('))).not.toMatch(/\[/); // released: no longer refused, no mark

      const done = await call('nyx_import_commit', { import_id: imp.id });
      expect(done.isError).toBe(false);
      const rows = await pagesOf((await db.admin.query("select id from nyx.users where handle = 'hal'")).rows[0].id);
      expect(rows.map((p) => p.source_id)).toEqual(['upload/Plain.md', 'upload/Wifi.md']);
      for (const p of rows) { onlyValues(p.body, p.source_id); expect(detectSecrets(p.body)).toEqual([]); }
    } finally { await c.close(); }
  });

  it('a file refused only for its name, with nothing secret in it, is marked and released "as it is", not "blanked"', async () => {
    const who = await person('jo');
    const imp = await upload(who, { 'passwords.md': '# P\nnothing at all\n', 'Wifi.md': NOTES['Wifi.md'] });
    const items = await refusedItems(who, imp.id);
    expect(Object.fromEntries(items.map((i) => [i.path, i.secret.map((s) => s.kind)]))).toEqual({ 'passwords.md': ['file name that says it holds secrets'], 'Wifi.md': ['password line'] });
    const { c, call } = await mcp('jo');
    try {
      const status = await call('nyx_import_status', { import_id: imp.id });
      const line = (p: string) => status.text.split('\n').find((l) => l.startsWith(`- ${p} (`));
      expect(line('passwords.md')).toMatch(/\[can be brought in as it is\]$/);
      expect(line('Wifi.md')).toMatch(/\[can be brought in blanked\]$/);
      // one of each: each is said for what it is
      const both = await call('nyx_import_release', { import_id: imp.id, paths: ['passwords.md', 'Wifi.md'] });
      expect(both.isError).toBe(false);
      expect(both.text).toContain('Released 2 files. The secret parts of 1 file were removed');
      expect(both.text).toContain('1 file is released as it is: only the file name looked secret, so nothing in it was blanked.');
      expect(both.text).toContain('- passwords.md (as it is)\n- Wifi.md');
    } finally { await c.close(); }
    // only the name-only one: no word about secret parts being removed
    const imp2 = await upload(who, { 'passwords.md': '# P\nnothing at all\n' });
    const m2 = await mcp('jo');
    try {
      const only = await m2.call('nyx_import_release', { import_id: imp2.id, paths: ['passwords.md'] });
      expect(only.isError).toBe(false);
      expect(only.text).toMatch(/^Released 1 file\. It is released as it is: only the file name looked secret, so nothing in it was blanked\. Now:/);
      expect(only.text).not.toContain('secret parts');
    } finally { await m2.c.close(); }
    await who.del(`/api/imports/${imp.id}`); await who.del(`/api/imports/${imp2.id}`);
  });

  it('the 422 says back at most 200 of the caller\'s paths, with a count of the rest', async () => {
    const who = await person('kit');
    const imp = await uploadMixed(who);
    const junk = Array.from({ length: 450 }, (_, i) => `junk/${i}-${'x'.repeat(50)}.md`);
    const r = await who.post(`/api/imports/${imp.id}/release`, { paths: junk });
    expect(r.status).toBe(422);
    expect(r.json.error.paths).toHaveLength(200); expect(r.json.error.refused).toHaveLength(200); expect(r.json.error.more).toBe(250);
    expect(r.json.error.paths[0]).toBe(junk[0]);
    const p = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md', ...junk], partial: true });
    expect(p.status).toBe(200);
    expect(p.json.released).toEqual(['Wifi.md']); expect(p.json.refused).toHaveLength(200); expect(p.json.refused_more).toBe(250);
    const { c, call } = await mcp('kit');
    try {
      const t = await call('nyx_import_release', { import_id: imp.id, paths: junk });
      expect(t.isError).toBe(true); expect(t.text).toContain('- and 430 more');
    } finally { await c.close(); }
    await who.del(`/api/imports/${imp.id}`);
  });

  it('REST: all or nothing by default (the web), with each path and its code; partial: true matches the tool', async () => {
    const who = await person('ike');
    const imp = await uploadMixed(who);
    const all = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md', NAMED, 'Long.md', 'Nope.md'] });
    expect(all.status).toBe(422); expect(all.json.error.code).toBe('cannot_release');
    expect(all.json.error.paths).toEqual([NAMED, 'Long.md', 'Nope.md']);
    expect(all.json.error.refused).toEqual([{ path: NAMED, code: 'name_secret' }, { path: 'Long.md', code: 'still_secret' }, { path: 'Nope.md', code: 'not_held' }]);
    expect((await who.get(`/api/imports/${imp.id}`)).json.import.counts).toMatchObject({ refused: 3 }); // nothing moved
    expect((await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md'], partial: 'yes' })).status).toBe(422);
    const part = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md', NAMED, 'Long.md'], partial: true });
    expect(part.status).toBe(200);
    expect(part.json.released).toEqual(['Wifi.md']);
    expect(part.json.refused).toEqual([{ path: NAMED, code: 'name_secret' }, { path: 'Long.md', code: 'still_secret' }]);
    expect(part.json.import.counts).toMatchObject({ refused: 2 });
    const none = await who.post(`/api/imports/${imp.id}/release`, { paths: [NAMED, 'Long.md'], partial: true });
    expect(none.status).toBe(422); expect(none.json.error.refused.map((x: any) => x.code)).toEqual(['name_secret', 'still_secret']);
    // the web's call (no partial) of a file already released: 200, as before, with released naming it
    const ok = await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md'] });
    expect(ok.status).toBe(200); expect(ok.json).toMatchObject({ released: ['Wifi.md'], refused: [], refused_more: 0 });
    noValues(all.text + part.text + none.text, 'answers');
    await who.del(`/api/imports/${imp.id}`);
  });
});

// ---------------------------------------------------------------- review fixes (tier 1): a blanked page must never hold a secret
const person = async (handle: string) => new Client(api).signIn(handle).catch(async () => { await db.admin.query('insert into nyx.users (handle, display_name) values ($1, $1)', [handle]); return new Client(api).signIn(handle); });
const WORDS12 = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
const clean = (t: string | null, gone: string[], keep: string[] = []) => {
  expect(t).not.toBeNull();
  for (const g of gone) expect(t, `kept ${g}`).not.toContain(g);
  for (const k of keep) expect(t, `lost ${k}`).toContain(k);
  expect(detectSecrets(t!)).toEqual([]);
};

describe('B1: seed and recovery phrases are never blanked inside their label', () => {
  it('a phrase on the label line goes from the separator to the end of the line, and the label stays', () => {
    for (const label of ['seed phrase', 'Recovery phrase', 'mnemonic', 'Seed Phrase']) {
      const r = blankSecrets(`${label}: ${WORDS12}\n`);
      clean(r.text, ['ability', 'absurd', 'accident'], [`${label}: ${BLANK_MARK}`]);
    }
    clean(blankSecrets('Recovery codes: 8f3k-29dk 7h2m-48sl 1q9z-77xw\n').text, ['8f3k-29dk', '7h2m-48sl', '1q9z-77xw'], ['Recovery codes:']);
  });
  it('the lines that carry on the same list go too (12 or 24 words across lines, a list of codes)', () => {
    const wrapped = blankSecrets(`Recovery phrase: abandon ability able about above absent\nabsorb abstract absurd abuse access accident\n\nNext heading text\n`);
    clean(wrapped.text, ['ability', 'absorb', 'accident'], ['Next heading text']);
    const w24 = `${WORDS12} ${WORDS12.split(' ').reverse().join(' ')}`.split(' ');
    const under = blankSecrets(`seed phrase\n${w24.slice(0, 12).join(' ')}\n${w24.slice(12).join(' ')}\n\nafter\n`);
    clean(under.text, ['ability', 'absent', 'accident'], ['after']);
    const codes = blankSecrets('Backup codes:\n\n- 8f3k29dk\n- 7h2m48sl\n- 1q9z77xw\n\nafter\n');
    clean(codes.text, ['8f3k29dk', '7h2m48sl', '1q9z77xw'], ['Backup codes:', 'after']);
    const numbered = blankSecrets(`mnemonic:\n${WORDS12.split(' ').map((w, i) => `${i + 1}. ${w}`).join('\n')}\n`);
    clean(numbered.text, ['ability', 'accident'], ['mnemonic:']);
  });
  it('a word that is only part of a label is never the place that is blanked', () => {
    const r = blankSecrets(`Wallet note\nseed phrase: ${WORDS12} (keep safe)\n`);
    clean(r.text, ['ability', 'accident'], ['Wallet note', 'seed phrase:']);
    expect(r.text).not.toMatch(/seed \[secret removed/);
  });
});

describe('F1: a long line keeps its labels (a seed phrase on a line over 20,000 characters)', () => {
  const img = 'data:image/png;base64,' + Buffer.from(Array.from({ length: 16000 }, (_, i) => (i * 7919 + (i >> 3)) % 251)).toString('base64');
  const pad = Array.from({ length: 30 }, (_, i) => 'x'.repeat(700) + i).join(' ');
  it('a markdown wallet note with an inline image, and a one-line JSON export', () => {
    clean(blankSecrets(`Seed phrase: ${WORDS12} ![qr](${img})\n`).text, ['ability', 'accident'], ['Seed phrase:']);
    clean(blankSecrets(`{"name":"My wallet","seed phrase":"${WORDS12}","avatar":"${img}"}\n`).text, ['ability', 'accident'], ['"seed phrase"']);
  });
  it('the label is at either end of the line, and the line has other characters', () => {
    clean(blankSecrets(`seed phrase: ${WORDS12} ${pad}\n`).text, ['ability', 'accident']);
    clean(blankSecrets(`${pad} Recovery codes: 8f3k-29dk 7h2m-48sl\n`).text, ['8f3k-29dk', '7h2m-48sl']);
    const r = blankSecrets(`seed phrase: ${WORDS12} ${'\u00e9'.repeat(21000)}\n`);
    if (r.text !== null) { expect(r.text).not.toContain('ability'); expect(r.text).not.toContain('accident'); expect(detectSecrets(r.text)).toEqual([]); }
  });
});

describe('B2: the marker is a placeholder only when nothing real follows it', () => {
  const after = ['/ Winter2023!q', '-Hunter22xyz!', '(old: Winter2023!q)', ', Spring2024!x', '/ backup: Spring2024!x'];
  it('the detector (the normal import path, no release) still refuses a marker with another secret after it', () => {
    for (const label of ['password', 'api_key', 'DB_PASSWORD', 'token']) {
      for (const x of after) expect(detectSecrets(`${label}: ${BLANK_MARK} ${x}`), `${label}: MARK ${x}`).not.toEqual([]);
      expect(detectSecrets(`${label}: ${BLANK_MARK}`), label).toEqual([]);
    }
    for (const ok of [`password: ${BLANK_MARK}.`, `password: "${BLANK_MARK}"`, `password: ${BLANK_MARK} / ${BLANK_MARK}`, `| mail | ${BLANK_MARK} |`]) expect(detectSecrets(ok), ok).toEqual([]);
  });
  it('a second value on the same line is blanked too', () => {
    for (const t of ['password: Hunter22xyz / Winter2023!q', 'password: Hunter22xyz (old: Winter2023!q)', 'password: hunter22xyz / backup: Spring2024!x', 'api_key: Zq7x9Lm2Pw4Rt8Yv3Bn6Kd (old: Winter2023!q)']) {
      const r = blankSecrets(`${t}\n`);
      clean(r.text, ['Winter2023!q', 'Spring2024!x', 'Hunter22xyz', 'hunter22xyz', 'Zq7x9Lm2Pw4Rt8Yv3Bn6Kd']);
    }
  });
  it('through the upload: a note holding the marker and another secret is refused, not imported', async () => {
    const who = await person('hal');
    const imp = await upload(who, { 'Bypass.md': `# Bypass\npassword: ${BLANK_MARK} -Hunter22xyz!\n`, 'Fine.md': '# Fine\nx\n' });
    expect(imp.counts).toMatchObject({ refused: 1, new: 1 });
    await who.del(`/api/imports/${imp.id}`);
  });
});

describe('B3: a secret in the file path is never released', () => {
  const TOK = 'sk' + '-QQQQQQQQQQQQQQQQQQQQQQQQQQ0123';
  it('checkKey: a released path skips the name rule only, not a secret inside the path', () => {
    const counts = newCounts();
    expect(checkKey('passwords.md', counts, { allowSecret: true })).toBe(false);
    expect(checkKey(`Deploy ${TOK}.md`, counts, { allowSecret: true })).toBe(true);
    expect(checkKey(`passwords ${TOK}.md`, counts, { allowSecret: true })).toBe(true);
  });
  it('the file stays refused with the kind "secret in the file name"; release says 422; nothing is kept', async () => {
    const who = await person('fay');
    const imp = await upload(who, { [`Deploy ${TOK}.md`]: '# Deploy\nnothing secret here\n', 'Fine.md': '# Fine\nx\n' });
    expect(imp.counts).toMatchObject({ refused: 1, new: 1 });
    const items = await refusedItems(who, imp.id);
    expect(items[0].secret).toEqual([{ line: null, kind: 'secret in the file name' }]);
    expect(walk(join(dir, imp.id))).toEqual(['files/Fine.md']);
    const r = await who.post(`/api/imports/${imp.id}/release`, { paths: [`Deploy ${TOK}.md`] });
    expect(r.status).toBe(422);
    const done = (await who.post(`/api/imports/${imp.id}/commit`)).json.import;
    expect(done.result).toMatchObject({ created: 1, refused: 1 });
    expect(JSON.stringify(await pagesOf((await db.admin.query("select id from nyx.users where handle = 'fay'")).rows[0].id))).not.toContain(TOK);
  });
  it('the commit looks at the path again: a released item whose path holds a secret is not imported', async () => {
    const who = await person('gus');
    const imp = await upload(who, { 'passwords.md': '# Pantry list\nflour\n', 'Fine.md': '# Fine\nx\n' });
    // the item rows and the files are changed behind the service's back, as a bug or a crash could leave them
    const name = `Deploy ${TOK}.md`;
    const row = (await db.admin.query('select items from nyx.imports where id = $1', [imp.id])).rows[0].items as { path: string; reason: string | null }[];
    row.push({ path: name, action: 'new', reason: 'secret_blanked', title: 'Deploy', secret: [{ line: null, kind: 'file name that says it holds secrets' }] } as never);
    await db.admin.query('update nyx.imports set items = $2 where id = $1', [imp.id, JSON.stringify(row)]);
    (await import('node:fs')).writeFileSync(join(dir, imp.id, 'files', name), '# Deploy\nclean\n');
    await who.post(`/api/imports/${imp.id}/commit`);
    const rows = await pagesOf((await db.admin.query("select id from nyx.users where handle = 'gus'")).rows[0].id);
    expect(JSON.stringify(rows)).not.toContain(TOK);
  });
});

describe('S1: time and memory', () => {
  it('a 400 KB single line answers in bounded time and memory, with nothing secret left', () => {
    const line = 'a '.repeat(200_000) + 'sk' + '-abcdefghijklmnopqrstuvwxyz0123';
    const rss0 = process.memoryUsage().rss; const t0 = Date.now();
    const r = blankSecrets(`${line}\nnext\n`);
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(process.memoryUsage().rss - rss0).toBeLessThan(400e6);
    if (r.text !== null) { expect(r.text).not.toContain('sk-abcdefghij'); expect(detectSecrets(r.text)).toEqual([]); expect(r.text).toContain('next'); }
  });
  it('a line with many words is not tried word by word: the deadline is checked inside the loop', () => {
    const t0 = Date.now();
    const r = blankSecrets('x '.repeat(30_000) + 'api_key: Zq7x9Lm2Pw4Rt8Yv3Bn6Kd1Hs5\n', { budgetMs: 300 });
    expect(Date.now() - t0).toBeLessThan(3000);
    if (r.text !== null) expect(r.text).not.toContain('Zq7x9Lm2Pw4Rt8');
  });
  it('through the upload: the long line does not stop the other notes of the upload from being released', async () => {
    const who = await person('ivy');
    const big = Array.from({ length: 70_000 }, (_, i) => `w${(i * 7919) % 100003}`).join(' ') + ' sk' + '-abcdefghijklmnopqrstuvwxyz0123\n'; // one 480 KB line
    const t0 = Date.now();
    const imp = await upload(who, { 'Big.md': big, 'Wifi.md': NOTES['Wifi.md'], 'Keys.md': NOTES['Keys.md'], 'Plain.md': NOTES['Plain.md'] });
    expect(Date.now() - t0).toBeLessThan(20_000);
    const items = await refusedItems(who, imp.id);
    expect(items.map((i) => i.path).sort()).toEqual(['Big.md', 'Keys.md', 'Wifi.md']);
    for (const p of ['Wifi.md', 'Keys.md']) expect(items.find((i) => i.path === p)!.secret.at(-1)!.kind).not.toBe('still looks secret after blanking');
    expect((await who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md', 'Keys.md'] })).status).toBe(200);
    expect(walk(join(dir, imp.id)).filter((f) => f.startsWith('files/Big') || f.includes('Big.md') && !f.startsWith('blanked/'))).toEqual([]);
    await who.del(`/api/imports/${imp.id}`);
  });
  it('one budget for the whole upload: when it is spent, the rest are not blanked, nothing is kept, and no original stays', async () => {
    const root = scratch(); const files = join(root, 'files'); const out = join(root, 'blanked');
    const fs = await import('node:fs');
    fs.mkdirSync(files, { recursive: true });
    for (const k of ['A.md', 'B.md']) fs.writeFileSync(join(files, k), 'password: Hunter22xyz\n');
    const reports = await blankOffThread(files, out, ['A.md', 'B.md'], { totalMs: 0 });
    expect(reports.map((r) => [r.key, r.blanked, r.found.at(-1)!.kind])).toEqual([['A.md', false, 'still looks secret after blanking'], ['B.md', false, 'still looks secret after blanking']]);
    expect(walk(root)).toEqual([]);
  });
});

describe('S1/N1: a failure belongs to its own note', () => {
  it('a note whose copy cannot be written is reported as not blanked, leaves no copy, and the others are blanked', async () => {
    const fs = await import('node:fs');
    const root = scratch(); const files = join(root, 'files'); const out = join(root, 'blanked');
    fs.mkdirSync(join(files, 'sub'), { recursive: true }); fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(join(out, 'sub'), 'a file where a folder is needed'); // the copy of sub/B.md cannot be made
    for (const k of ['A.md', 'sub/B.md', 'C.md']) fs.writeFileSync(join(files, k), 'password: Hunter22xyz\n');
    const reports = await blankOffThread(files, out, ['A.md', 'sub/B.md', 'C.md']);
    expect(reports.map((r) => [r.key, r.blanked])).toEqual([['A.md', true], ['sub/B.md', false], ['C.md', true]]);
    expect(reports[1].found.at(-1)!.kind).toBe('still looks secret after blanking');
    expect(walk(root).sort()).toEqual(['blanked/A.md', 'blanked/C.md', 'blanked/sub']);
  });
  it('a worker that dies (out of memory) costs only the note it was on: that note and its copy are gone, the rest carry on in a new worker', async () => {
    const fs = await import('node:fs');
    const root = scratch(); const files = join(root, 'files'); const out = join(root, 'blanked');
    fs.mkdirSync(files, { recursive: true });
    fs.writeFileSync(join(files, 'A.md'), 'password: Hunter22xyz\n');
    // 60,000 short lines with a secret at the end: more working memory than the small limit below allows
    fs.writeFileSync(join(files, 'Big.md'), Array.from({ length: 400_000 }, (_, i) => `row ${i} ok`).join('\n') + '\npassword: Hunter22xyz\n');
    fs.writeFileSync(join(files, 'Z.md'), 'password: Hunter22xyz\n');
    const reports = await blankOffThread(files, out, ['A.md', 'Big.md', 'Z.md'], { limitMb: 16 });
    const by = Object.fromEntries(reports.map((r) => [r.key, r.blanked]));
    expect(by['Big.md']).toBe(false);
    expect(reports.find((r) => r.key === 'Big.md')!.found.at(-1)!.kind).toBe('still looks secret after blanking');
    expect(fs.existsSync(join(files, 'Big.md'))).toBe(false); expect(fs.existsSync(join(out, 'Big.md'))).toBe(false);
    expect(reports.map((r) => r.key).sort()).toEqual(['A.md', 'Big.md', 'Z.md']);
  });
});

describe('S2: an encrypted key block goes whole, whatever its entropy', () => {
  const body = ['MIIEowIBAAKCAQEAinventedBODYLINEONE00', 'MIIEowIBAAKCAQEAinventedBODYLINETWO00', 'shortTAILinvented'];
  it('the END line is looked for first, blank lines inside the block are ignored', () => {
    const r = blankSecrets(`before\n-----BEGIN RSA PRIV${''}ATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\n\n${body.join('\n')}\n-----END RSA PRIVATE KEY-----\nafter\n`);
    expect(r.text).toBe(`before\n${BLANK_MARK}\nafter\n`);
    const spaced = blankSecrets(`-----BEGIN PRIV${''}ATE KEY-----\n\n${body.join('\n\n')}\n\n-----END PRIVATE KEY-----\ntail\n`);
    expect(spaced.text).toBe(`${BLANK_MARK}\ntail\n`);
  });
  it('a look-alike letter in the BEGIN line does not hide the block', () => {
    const r = blankSecrets(`-----BEGIN RSA PRIVАTE KEY-----\n${body.join('\n')}\n-----END RSA PRIVATE KEY-----\nafter\n`);
    clean(r.text, ['BODYLINEONE', 'BODYLINETWO', 'shortTAIL', 'END RSA'], ['after']);
  });
});

describe('N4: a token that wraps onto the next line', () => {
  it('the tail on the next line goes too', () => {
    const r = blankSecrets(`token: ghp_${'a'.repeat(20)}\n${'a'.repeat(16)}\nnext line\n`);
    clean(r.text, ['aaaaaaaa'], ['next line']);
  });
});

describe('S3 and N3: release and commit at the same moment; a release that did not finish', () => {
  it('a commit that claims the run right after a release reports the counts of the released run', async () => {
    const who = await person('jon');
    const imp = await upload(who);
    const blocker = await db.admin.connect();
    try {
      await blocker.query('begin');
      await blocker.query('select 1 from nyx.imports where id = $1 for update', [imp.id]); // both requests below queue behind this lock
      const rel = who.post(`/api/imports/${imp.id}/release`, { paths: ['Wifi.md', 'Keys.md', 'Deploy.md', 'Table.md'] });
      await new Promise((r) => setTimeout(r, 400)); // the release is waiting for the row first
      const com = who.post(`/api/imports/${imp.id}/commit`); // reads the run (refused: 4), then waits to claim it
      await new Promise((r) => setTimeout(r, 400));
      await blocker.query('commit');
      const [r1, r2] = await Promise.all([rel, com]);
      expect(r1.status).toBe(200); expect(r2.status).toBe(200);
      expect(r2.json.import.result).toMatchObject({ created: 5, refused: 0 });
    } finally { blocker.release(); }
  });
  it('a refused note whose blanked copy was left among the files (a release that did not finish) is dropped by the commit, not imported', async () => {
    const who = await person('kay');
    const imp = await upload(who, { 'Wifi.md': NOTES['Wifi.md'], 'Plain.md': NOTES['Plain.md'] });
    const fs = await import('node:fs');
    fs.renameSync(join(dir, imp.id, 'blanked', 'Wifi.md'), join(dir, imp.id, 'files', 'Wifi.md')); // moved, but the transaction never committed
    const done = (await who.post(`/api/imports/${imp.id}/commit`)).json.import;
    expect(done.state).toBe('done');
    expect(done.result).toMatchObject({ created: 1, refused: 1 });
    const rows = await pagesOf((await db.admin.query("select id from nyx.users where handle = 'kay'")).rows[0].id);
    expect(rows.map((p) => p.source_id)).not.toContain('upload/Wifi.md');
  });
});

describe('a refused file with no blanked copy says so in its kind', () => {
  it('a passwords.md that is not UTF-8 is "couldn\'t be read to blank", never the name kind, and release is 422', async () => {
    const bytes = Buffer.from([0xff, 0xfe, 0xfa, 0x70, 0x77, 0x3d, 0xc3, 0x28, 0xa0, 0xa1, 0x0a]);
    const up = await uploadZip(ana, api, zipOf({ 'passwords.md': bytes, 'Plain.md': NOTES['Plain.md'] }));
    expect(up.status).toBe(201);
    const imp = up.json.import;
    const items = await refusedItems(ana, imp.id);
    expect(items.map((i) => [i.path, i.secret.map((s) => s.kind)])).toEqual([['passwords.md', ["couldn't be read to blank"]]]);
    const r = await ana.post(`/api/imports/${imp.id}/release`, { paths: ['passwords.md'] });
    expect(r.status).toBe(422);
    await ana.del(`/api/imports/${imp.id}`);
  });
  it('the rule: every refused file whose kind is releasable has a blanked copy; the others carry a non-releasable kind', async () => {
    const files: Record<string, string | Buffer> = { ...NOTES, 'passwords.md': Buffer.from([0xff, 0xfe, 0xc3, 0x28]) };
    const imp = (await uploadZip(ana, api, zipOf(files))).json.import;
    const NON = new Set(["couldn't be read to blank", 'still looks secret after blanking', 'secret in the file name']);
    for (const i of await refusedItems(ana, imp.id)) {
      const releasable = !i.secret.some((s) => NON.has(s.kind));
      const r = await ana.post(`/api/imports/${imp.id}/release`, { paths: [i.path] });
      expect(r.status, i.path).toBe(releasable ? 200 : 422);
    }
    await ana.del(`/api/imports/${imp.id}`);
  });
});
