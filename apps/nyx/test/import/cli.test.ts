import { afterAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../scripts/import.ts';
import { MemorySink } from './memorySink.ts';
import { cleanupWikis, makeStudioWiki, makeWiki } from './util.ts';

afterAll(cleanupWikis);
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = makeStudioWiki();
const SCRIPT = join(HERE, '..', '..', 'scripts', 'import.ts');
const M = 'ZQXMARK';

const run = async (argv: string[], deps = {}) => { const lines: string[] = []; const code = await runCli(argv, (l) => lines.push(l), deps); return { code, out: lines.join('\n') }; };

/** A wiki where every string that could be echoed carries the marker. */
function markedWiki(): string {
  const tok = ['gh', 'p_', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gH3jK5'].join('');
  const root = makeWiki({
    [`${M}-dir/${M}-note.md`]: `---\ntitle: ${M} title\naliases: [${M} alias, "${M} two"]\ncreated: 2024-01-01\ntags: [${M}tag]\n${M}key: ${M}value\n---\n# ${M} title\n\nbody ${M} [[${M} link]] [[${M}-missing]] ![[${M}.png]] [[${M}-dir/${M}-leaky]]\n`,
    [`${M}-dir/${M}-hdr.md`]: `---\ndescription: ${M} description\nsource: ${M} source\nstale_after: 2999-01-01\nstatus: superseded\ntype: ${M}\n---\n${M} body\n`,
    [`${M}-dir/${M}-leaky.md`]: `# ${M} leaky\n\ntoken ${tok} ${M}\n`,
    [`${M}-dir/${M}-pw.md`]: `---\ntitle: ${M} pw\npassword: ${M}hunter22\n---\nx\n`,
    [`${M} passwords.md`]: `${M} body\n`,
    [`${M}-bad.md`]: new Uint8Array([0xff, 0xfe, 0x41, 0x42]),
    [`${M}-empty.md`]: '',
    [`${M}-yaml.md`]: `---\n__proto__: ${M}\nnested:\n  ${M}: ${M}\nblock: |\n  ${M}\n---\n${M} text\n`,
    [`${M}-dup/Same.md`]: `${M} a\n`,
    [`.${M}-hidden/x.md`]: `${M}\n`,
  });
  const outside = makeWiki({ [`${M}-out.md`]: `${M} outside\n` });
  symlinkSync(join(outside, `${M}-out.md`), join(root, `${M}-link.md`));
  symlinkSync(outside, join(root, `${M}-linkdir`));
  linkSync(join(root, `${M}-dup/Same.md`), join(root, `${M}-hard.md`));
  return root;
}

describe('dry run output is counts only', () => {
  it('fixture: counts, no stack, exit 0, DRY RUN by default writes nothing', async () => {
    const sink = new MemorySink();
    const r = await run([FIXTURE, '--user', 'ana', '--wiki', 'studio'], { sinkFor: async () => sink });
    expect(r.code).toBe(0);
    expect(r.out).toContain('nyx-import dry-run');
    expect(r.out).toContain('files_found=30');
    expect(r.out).toContain('create=28');
    expect(r.out).toContain('suggestion: 2 people/project notes have no aliases');
    expect(sink.calls).toEqual([]);
    for (const line of r.out.split('\n')) expect(line).toMatch(/^(nyx-import (dry-run|apply)|store=.*|[a-z0-9_]+=\d+|\(counts only.*\)|\(gone may.*\)|\d+ notes look like .*|suggestion: \d+ people\/project notes have no aliases)$/);
  });
  it('a marked wiki: the marker never appears, in dry run or apply', async () => {
    const root = markedWiki();
    const dry = await run([root, '--user', 'ana', '--wiki', 'studio']);
    expect(dry.code).toBe(0);
    expect(dry.out).not.toContain(M);
    expect(dry.out).not.toContain(root);
    expect(dry.out).toMatch(/refused_secret=\d/);
    const sink = new MemorySink();
    const real = await run([root, '--user', 'ana', '--wiki', 'studio', '--apply'], { sinkFor: async () => sink });
    expect(real.code).toBe(0);
    expect(real.out).toContain('nyx-import apply');
    expect(real.out).not.toContain(M);
    expect(real.out).not.toContain(root);
    expect(sink.rows.size).toBeGreaterThan(0);
  });
  it('a sink that throws with wiki text in its message prints only counts', async () => {
    const root = markedWiki();
    const sink = new MemorySink();
    sink.write = async (ops) => { throw new Error(`${M} ${ops[0].note.title} ${ops[0].note.body}`); };
    const r = await run([root, '--user', 'ana', '--wiki', 'studio', '--apply'], { sinkFor: async () => sink });
    expect(r.out).not.toContain(M);
    expect(r.out).toMatch(/failed=\d/);
  });
  it('a sink factory that throws with text prints a code only', async () => {
    const r = await run([markedWiki(), '--user', 'ana', '--wiki', 'studio'], { sinkFor: async () => { throw new Error(`${M} secret text`); } });
    expect(r).toEqual({ code: 1, out: 'error=internal' });
  });
  it('errors print a code: missing folder, a file as folder, unreadable folder', async () => {
    const root = makeWiki({ [`${M}.md`]: 'x' });
    const missing = await run([join(root, `${M}-missing`), '--user', 'ana', '--wiki', 'studio']);
    expect(missing).toEqual({ code: 1, out: 'error=root_unusable' });
    const file = await run([join(root, `${M}.md`), '--user', 'ana', '--wiki', 'studio']);
    expect(file).toEqual({ code: 1, out: 'error=root_unusable' });
    mkdirSync(join(root, `${M}-locked`));
    writeFileSync(join(root, `${M}-locked`, 'a.md'), 'x');
    chmodSync(join(root, `${M}-locked`), 0o000);
    try {
      const r = await run([root, '--user', 'ana', '--wiki', 'studio']);
      expect(r.out).not.toContain(M);
    } finally { chmodSync(join(root, `${M}-locked`), 0o755); }
  });
  it('too many files is a code', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3; i++) files[`${M}${i}.md`] = 'x';
    // the default limit is 20,000; the code path is covered by the scan tests, here we check it surfaces as a code
    const { scanFolder } = await import('../../src/import/scan.ts');
    const { newCounts, ImportError } = await import('../../src/import/common.ts');
    expect(() => scanFolder(makeWiki(files), newCounts(), { maxFiles: 2 })).toThrowError(new ImportError('too_many_files'));
  });
  it('usage problems print only "error=usage" and echo nothing the user typed', async () => {
    for (const argv of [[], ['--user', 'ana', '--wiki', 'studio'], [FIXTURE], [FIXTURE, '--user', `bad handle ${M}`], [FIXTURE, '--user', 'ana', '--wiki', 'studio', `--${M}`], [FIXTURE, 'extra', '--user', 'ana', '--wiki', 'studio']]) {
      const r = await run(argv);
      expect(r).toEqual({ code: 2, out: 'error=usage' });
    }
  });
  it('--apply with no sink wired is refused with a code, and writes nothing', async () => {
    expect(await run([FIXTURE, '--user', 'ana', '--wiki', 'studio', '--apply'])).toEqual({ code: 2, out: 'error=no_sink' });
  });
});

describe('--list-refused and --allow', () => {
  const secretWiki = () => makeWiki({
    [`${M}-dir/${M}-note.md`]: `# ${M} pw\n\npassword: ${M}hunter22\n`,
    [`${M} passwords.md`]: `${M} body\n`,
    [`${M}-ok.md`]: `# ${M} ok\n\nfine\n`,
  });
  it('off by default: no such lines, no files', async () => {
    const r = await run([secretWiki(), '--user', 'ana', '--wiki', 'studio']);
    expect(r.out).not.toMatch(/list_refused|allowed_by_owner|allow_entries/);
  });
  it('--list-refused writes paths and reason codes to a new 0600 file, and prints only a count', async () => {
    const out = join(makeWiki(), 'refused.txt');
    const r = await run([secretWiki(), '--user', 'ana', '--wiki', 'studio', '--list-refused', out]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('list_refused_written=2');
    expect(r.out).not.toContain(M);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const lines = readFileSync(out, 'utf8').trim().split('\n').sort();
    expect(lines).toEqual([`${M} passwords.md\tfile_name`, `${M}-dir/${M}-note.md\tcredential_line`].sort());
  });
  it('refuses a file that exists, a symlink, a file inside the wiki folder, and a missing folder', async () => {
    const wiki = secretWiki();
    const dir = makeWiki({ 'exists.txt': 'x' });
    symlinkSync(join(dir, 'exists.txt'), join(dir, 'link.txt'));
    for (const target of [join(dir, 'exists.txt'), join(dir, 'link.txt')]) expect(await run([wiki, '--user', 'ana', '--wiki', 'studio', '--list-refused', target])).toEqual({ code: 2, out: 'error=list_exists' });
    expect(readFileSync(join(dir, 'exists.txt'), 'utf8')).toBe('x');
    expect(await run([wiki, '--user', 'ana', '--wiki', 'studio', '--list-refused', join(wiki, 'inside.txt')])).toEqual({ code: 2, out: 'error=list_inside_wiki' });
    expect(await run([wiki, '--user', 'ana', '--wiki', 'studio', '--list-refused', join(wiki, `${M}-dir`, 'x.txt')])).toEqual({ code: 2, out: 'error=list_inside_wiki' });
    expect(await run([wiki, '--user', 'ana', '--wiki', 'studio', '--list-refused', join(dir, `${M}-nodir`, 'x.txt')])).toEqual({ code: 2, out: 'error=list_unwritable' });
  });
  it('a wiki reached through a symlink cannot hide the list file inside it', async () => {
    const wiki = secretWiki();
    const holder = makeWiki();
    symlinkSync(wiki, join(holder, 'viaLink'));
    expect(await run([join(holder, 'viaLink'), '--user', 'ana', '--wiki', 'studio', '--list-refused', join(wiki, 'x.txt')])).toEqual({ code: 2, out: 'error=list_inside_wiki' });
  });
  it('the inside-the-wiki check uses canonical paths (a folder named with other letter case cannot hide the file)', async () => {
    const wiki = secretWiki();
    const parts = wiki.split('/');
    const swapped = [...parts.slice(0, -1), parts[parts.length - 1].toUpperCase()].join('/');
    if (!existsSync(swapped)) return; // a case-sensitive file system: nothing to test
    expect(await run([swapped, '--user', 'ana', '--wiki', 'studio', '--list-refused', join(wiki, 'x.txt')])).toEqual({ code: 2, out: 'error=list_inside_wiki' });
    expect(await run([wiki, '--user', 'ana', '--wiki', 'studio', '--list-refused', join(swapped, 'y.txt')])).toEqual({ code: 2, out: 'error=list_inside_wiki' });
  });
  it('--allow imports the listed paths past the secret refusal; counts only; no leak', async () => {
    const allow = join(makeWiki(), 'allow.txt');
    writeFileSync(allow, `${M}-dir/${M}-note.md\n\n${M} passwords.md\r\n`);
    const sink = new MemorySink();
    const r = await run([secretWiki(), '--user', 'ana', '--wiki', 'studio', '--allow', allow, '--apply'], { sinkFor: async () => sink });
    expect(r.code).toBe(0);
    expect(r.out).toContain('allowed_by_owner=2');
    expect(r.out).toContain('allow_entries=2');
    expect(r.out).not.toContain(M);
    expect(sink.rows.size).toBe(3);
  });
  it('an allow file that is missing, a symlink, or not UTF-8 is a code', async () => {
    const d = makeWiki({ 'real.txt': 'a.md\n' });
    symlinkSync(join(d, 'real.txt'), join(d, 'link.txt'));
    writeFileSync(join(d, 'bad.txt'), new Uint8Array([0xff, 0xfe, 0x41]));
    for (const f of [join(d, `${M}-missing.txt`), join(d, 'link.txt'), join(d, 'bad.txt')]) {
      expect(await run([secretWiki(), '--user', 'ana', '--wiki', 'studio', '--allow', f])).toEqual({ code: 2, out: 'error=allow_unreadable' });
    }
  });
  it('through the real process: nothing but counts on either stream', () => {
    const out = join(makeWiki(), 'r.txt');
    const allow = join(makeWiki({ 'allow.txt': `${M}-ok.md\n` }), 'allow.txt');
    const r = spawnSync(process.execPath, [SCRIPT, secretWiki(), '--user', 'ana', '--wiki', 'studio', '--list-refused', out, '--allow', allow], { encoding: 'utf8', timeout: 20000 });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(M);
    expect(r.stdout).toContain('list_refused_written=2');
  });
});

describe('exit codes and report lines', () => {
  it('H4: apply exits 3 when anything failed or changed since the plan; 0 otherwise', async () => {
    const root = makeWiki({ 'a.md': '# A\n\nx', 'b.md': '# B\n\nx' });
    const failing = new MemorySink();
    failing.failOn = 'a.md';
    const r = await run([root, '--user', 'ana', '--wiki', 'studio', '--apply'], { sinkFor: async () => failing });
    expect(r.code).toBe(3);
    expect(r.out).toContain('failed=1');
    const stale = new MemorySink();
    stale.write = async (ops) => ops.map(() => 'stale' as const);
    expect((await run([root, '--user', 'ana', '--wiki', 'studio', '--apply'], { sinkFor: async () => stale })).code).toBe(3);
    expect((await run([root, '--user', 'ana', '--wiki', 'studio', '--apply'], { sinkFor: async () => new MemorySink() })).code).toBe(0);
    expect((await run([root, '--user', 'ana', '--wiki', 'studio'], { sinkFor: async () => failing })).code).toBe(0); // a dry run writes nothing
  });
  it('M4: when something is gone, the report says gone may include renames', async () => {
    const root = makeWiki({ 'a.md': '# A\n\nx' });
    const sink = new MemorySink();
    await run([root, '--user', 'ana', '--wiki', 'studio', '--apply'], { sinkFor: async () => sink });
    const { renameSync } = await import('node:fs');
    renameSync(join(root, 'a.md'), join(root, 'b.md'));
    const r = await run([root, '--user', 'ana', '--wiki', 'studio'], { sinkFor: async () => sink });
    expect(r.out).toContain('gone=1');
    expect(r.out).toContain('(gone may include renames)');
  });
  it('says how many notes look like they hold account or ID numbers', async () => {
    const root = makeWiki({ 'a.md': 'IBAN GB82 WEST 1234 5698 7654 32', 'b.md': 'SSN 123-45-6789', 'c.md': 'nothing' });
    const r = await run([root, '--user', 'ana', '--wiki', 'studio']);
    expect(r.out).toContain('2 notes look like they hold account or ID numbers');
    expect(r.out).not.toMatch(/ZQXMARK|GB82|123-45/);
  });
  it('the sink factory gets the handle and the wiki name', async () => {
    const seen: string[] = [];
    await run([FIXTURE, '--user', 'ana', '--wiki', 'little-brook'], { sinkFor: async (u: string, w: string) => { seen.push(u, w); return new MemorySink(); } });
    expect(seen).toEqual(['ana', 'little-brook']);
  });
});

describe('the real process', () => {
  const exec = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 20000 });
  it('prints counts on stdout, nothing on stderr, exit 0', () => {
    const r = exec([FIXTURE, '--user', 'ana', '--wiki', 'studio']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('files_found=30');
  });
  it('an error prints a code, no stack trace, nothing from the wiki', () => {
    const root = markedWiki();
    const r = exec([`${root}/${M}-nope`, '--user', 'ana', '--wiki', 'studio']);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('error=root_unusable\n');
    expect(r.stderr).toBe('');
    const u = exec([]);
    expect(u.status).toBe(2);
    expect(u.stdout + u.stderr).not.toMatch(/at |\.ts:/);
  });
  it('M3: a database that cannot be reached prints a code only: no pg warning, no stack, nothing on stderr', () => {
    const r = spawnSync(process.execPath, [SCRIPT, FIXTURE, '--user', 'ana', '--wiki', 'studio', '--apply'], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NYX_DATABASE_URL: 'postgres://nyx_app:x@127.0.0.1:1/nyx' } });
    expect(r.stdout).toBe('error=internal\n');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(1);
  });
  it('a marked wiki through the real process leaks nothing on either stream', () => {
    const root = markedWiki();
    const r = exec([root, '--user', 'ana', '--wiki', 'studio']);
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(M);
  });
});
