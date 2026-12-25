import { afterAll, describe, expect, it } from 'vitest';
import { linkSync, lstatSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readEntry, scanFolder, type ScanEntry } from '../../src/import/scan.ts'
import { cleanupWikis, counts, makeWiki } from './util.ts';

afterAll(cleanupWikis);
const mkfifoSync = (p: string) => { execFileSync('mkfifo', [p]); };
const keys = (r: ReturnType<typeof scanFolder>) => r.files.map((f) => f.key);

describe('scan', () => {
  it('skips hidden names, .obsidian, .trash, .git and node_modules, and counts them', () => {
    const root = makeWiki({ 'ok.md': 'x', '.hidden/a.md': 'x', '.obsidian/c.md': 'x', '.trash/d.md': 'x', '.git/e.md': 'x', 'node_modules/p/f.md': 'x', '.dot.md': 'x' });
    const c = counts();
    expect(keys(scanFolder(root, c))).toEqual(['ok.md']);
    expect(c.hidden_skipped).toBe(5);
    expect(c.dirs_skipped).toBe(1);
  });
  it('does not follow symlinks to files or folders, inside or outside, and counts them', () => {
    const outside = makeWiki({ 'secret.md': 'x', 'dir/in.md': 'x' });
    const root = makeWiki({ 'real.md': 'x', 'sub/inner.md': 'x' });
    symlinkSync(join(outside, 'secret.md'), join(root, 'out-file.md'));
    symlinkSync(outside, join(root, 'out-dir'));
    symlinkSync(join(root, 'real.md'), join(root, 'in-file.md'));
    symlinkSync(join(root, 'sub'), join(root, 'in-dir'));
    symlinkSync(join(root, 'missing.md'), join(root, 'dangling.md'));
    const c = counts();
    expect(keys(scanFolder(root, c))).toEqual(['real.md', 'sub/inner.md']);
    expect(c.symlinks).toBe(5);
  });
  it('does not read through a second name that is taken away after the open (#2118)', () => {
    const outside = join(makeWiki({ 'secret.md': 'OUTSIDE-bytes-2118' }), 'secret.md');
    const root = scanFolder(makeWiki(), counts()).root;
    const abs = join(root, 'note.md');
    // the entry as a scan records it when a folder was swapped for a link while it looked: the outside file, one name
    const st = lstatSync(outside, { bigint: true });
    const entry: ScanEntry = { key: 'note.md', abs, dev: st.dev, ino: st.ino };
    linkSync(outside, abs);
    // the name is gone while the handle is looked at, and is back before the path is asked again
    const res = readEntry(root, entry, { afterOpen: () => unlinkSync(abs), afterStat: () => linkSync(outside, abs) });
    expect(res).toEqual({ ok: false, reason: 'hardlink' });
  });
  it('refuses hard links, FIFOs; counts them', () => {
    const root = makeWiki({ 'a.md': 'x', 'b.md': 'y' });
    linkSync(join(root, 'a.md'), join(root, 'a-hard.md'));
    mkfifoSync(join(root, 'pipe.md'));
    const c = counts();
    expect(keys(scanFolder(root, c))).toEqual(['b.md']);
    expect(c.hardlinks).toBe(2);
    expect(c.special_files).toBe(1);
  });
  it('refuses a file replaced by a symlink between scan and read (O_NOFOLLOW), counted by the caller', () => {
    const outside = makeWiki({ 'o.md': 'outside' });
    const root = makeWiki({ 'a.md': 'inside' });
    const r = scanFolder(root, counts());
    unlinkSync(join(root, 'a.md'));
    symlinkSync(join(outside, 'o.md'), join(root, 'a.md'));
    expect(readEntry(r.root, r.files[0])).toEqual({ ok: false, reason: 'replaced' });
  });
  it('refuses a file whose folder was swapped for a symlink after the scan', () => {
    const outside = makeWiki({ 'd/a.md': 'outside' });
    const root = makeWiki({ 'd/a.md': 'inside' });
    const r = scanFolder(root, counts());
    execFileSync('mv', [join(root, 'd'), join(root, 'd.moved')]);
    symlinkSync(join(outside, 'd'), join(root, 'd'));
    const res = readEntry(r.root, r.files[0]);
    expect(res.ok).toBe(false);
  });
});
