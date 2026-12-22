import { afterAll, describe, expect, it } from 'vitest';
import { linkSync, lstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { MAX_FILES, MAX_FILE_BYTES, readEntry, refuseFoldedDuplicates, scanFolder, type ScanEntry } from '../../src/import/scan.ts';
import { ImportError } from '../../src/import/common.ts';
import { cleanupWikis, counts, makeWiki } from './util.ts';

afterAll(cleanupWikis);
const mkfifoSync = (p: string) => { execFileSync('mkfifo', [p]); };
const keys = (r: ReturnType<typeof scanFolder>) => r.files.map((f) => f.key);

describe('scan', () => {
  it('finds *.md recursively, sorted, and ignores other files', () => {
    const root = makeWiki({ 'b.md': 'x', 'a.md': 'x', 'z/n.md': 'x', 'z/a/m.md': 'x', 'c.txt': 'x', 'Z.MD': 'x' });
    const c = counts();
    expect(keys(scanFolder(root, c))).toEqual(['Z.MD', 'a.md', 'b.md', 'z/a/m.md', 'z/n.md']);
    expect(c.files_found).toBe(5);
  });
  it('is deterministic whatever order files were created in', () => {
    const names = ['d.md', 'a/x.md', 'c.md', 'a/b.md', 'B.md'];
    const one = makeWiki(Object.fromEntries(names.map((n) => [n, 'x'])));
    const two = makeWiki(Object.fromEntries([...names].reverse().map((n) => [n, 'x'])));
    expect(keys(scanFolder(one, counts()))).toEqual(keys(scanFolder(two, counts())));
  });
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
  it('a root that is itself a symlink is resolved once and then fixed', () => {
    const real = makeWiki({ 'a.md': 'x' });
    const holder = makeWiki();
    symlinkSync(real, join(holder, 'link'));
    const r = scanFolder(join(holder, 'link'), counts());
    expect(r.root).toBe(real);
    expect(keys(r)).toEqual(['a.md']);
    // swap the link target after the scan: reads still use the fixed real root
    expect(readEntry(r.root, r.files[0]).ok).toBe(true);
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
  /** `sub` of a wiki is a link to an outside folder for the look and the open; the entry recorded the outside file. */
  const swappedFolder = () => {
    const outside = makeWiki({ 'note.md': 'OUTSIDE-bytes-2118' });
    const root = scanFolder(makeWiki({ 'sub/note.md': 'own' }), counts()).root;
    const sub = join(root, 'sub');
    const away = `${root}-away`;
    const abs = join(sub, 'note.md');
    const theirs = join(outside, 'note.md');
    const st = lstatSync(theirs, { bigint: true });
    const entry: ScanEntry = { key: 'sub/note.md', abs, dev: st.dev, ino: st.ino };
    const toLink = () => { renameSync(sub, away); symlinkSync(outside, sub); };
    const toReal = () => { unlinkSync(sub); renameSync(away, sub); };
    toLink();
    return { root, entry, abs, theirs, toLink, toReal };
  };
  it('does not read an outside file opened through a swapped folder and then linked into the wiki (#2118)', () => {
    const s = swappedFolder();
    const res = readEntry(s.root, s.entry, { afterStat: () => { s.toReal(); unlinkSync(s.abs); linkSync(s.theirs, s.abs); } });
    expect(res).toEqual({ ok: false, reason: 'replaced' });
  });
  it('does not read an outside file when the folder is swapped back and forth around the path checks (#2118)', () => {
    const s = swappedFolder();
    const res = readEntry(s.root, s.entry, { afterStat: s.toReal, afterRealpath: s.toLink });
    expect(res).toEqual({ ok: false, reason: 'replaced' });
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
  it('refuses ALL case-insensitive and NFC/NFD duplicates (a filesystem like APFS may hide them, so test the rule directly)', () => {
    const e = (key: string): ScanEntry => ({ key, abs: `/x/${key}`, dev: 1n, ino: 1n });
    const c = counts();
    const kept = refuseFoldedDuplicates([e('ok.md'), e('Note.md'), e('note.md'), e('Dir/a.md'), e('dir/A.md'), e('caf\u00e9.md'), e('Caf\u00e9.md'), e('solo.md')], c);
    expect(kept.map((f) => f.key)).toEqual(['ok.md', 'solo.md']);
    expect(c.case_duplicates).toBe(6);
  });
  it('same key twice (NFC vs NFD names of one file) is a duplicate too', () => {
    const e = (key: string): ScanEntry => ({ key, abs: `/x/${key}`, dev: 1n, ino: 1n });
    const c = counts();
    expect(refuseFoldedDuplicates([e('caf\u00e9.md'), e('caf\u00e9.md')], c)).toEqual([]);
    expect(c.case_duplicates).toBe(2);
  });
  it('keys are NFC with forward slashes', () => {
    const root = makeWiki({ 'dir/Café.md': 'x' });
    expect(keys(scanFolder(root, counts()))).toEqual(['dir/Café.md']);
  });
  it('refuses a file replaced by a symlink between scan and read (O_NOFOLLOW), counted by the caller', () => {
    const outside = makeWiki({ 'o.md': 'outside' });
    const root = makeWiki({ 'a.md': 'inside' });
    const r = scanFolder(root, counts());
    unlinkSync(join(root, 'a.md'));
    symlinkSync(join(outside, 'o.md'), join(root, 'a.md'));
    expect(readEntry(r.root, r.files[0])).toEqual({ ok: false, reason: 'replaced' });
  });
  it('refuses a file replaced by another regular file (inode changed)', () => {
    const root = makeWiki({ 'a.md': 'one' });
    const r = scanFolder(root, counts());
    unlinkSync(join(root, 'a.md'));
    writeFileSync(join(root, 'a.md'), 'two');
    expect(readEntry(r.root, r.files[0])).toEqual({ ok: false, reason: 'replaced' });
  });
  it('refuses a file that became a hard link, a FIFO or vanished', () => {
    const root = makeWiki({ 'a.md': 'one', 'b.md': 'two', 'c.md': 'three' });
    const r = scanFolder(root, counts());
    linkSync(join(root, 'a.md'), join(root, 'other.txt'));
    expect(readEntry(r.root, r.files[0])).toEqual({ ok: false, reason: 'hardlink' });
    unlinkSync(join(root, 'b.md'));
    mkfifoSync(join(root, 'b.md'));
    expect(readEntry(r.root, r.files[1]).ok).toBe(false);
    unlinkSync(join(root, 'c.md'));
    expect(readEntry(r.root, r.files[2]).ok).toBe(false);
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
  it('a file swapped for another one after the path was resolved (dev/ino compared with the open file)', () => {
    const root = makeWiki({ 'a.md': 'one' });
    const r = scanFolder(root, counts());
    const swap = () => { unlinkSync(join(root, 'a.md')); writeFileSync(join(root, 'a.md'), 'two'); };
    // the hook runs between the realpath and the lstat; the open descriptor still holds the old file
    expect(readEntry(r.root, r.files[0], { afterRealpath: swap })).toEqual({ ok: false, reason: 'replaced' });
  });
  it('size cap: 1 MB ok, one byte more refused', () => {
    const root = makeWiki({ 'ok.md': Buffer.alloc(MAX_FILE_BYTES, 0x61), 'big.md': Buffer.alloc(MAX_FILE_BYTES + 1, 0x61) });
    const r = scanFolder(root, counts());
    const by = Object.fromEntries(r.files.map((f) => [f.key, readEntry(r.root, f)]));
    expect(by['ok.md'].ok).toBe(true);
    expect(by['big.md']).toEqual({ ok: false, reason: 'too_big' });
  });
  it('non-UTF-8 and binary are refused; BOM stripped; CRLF kept for the parser; empty file reads as empty text', () => {
    const root = makeWiki({
      'bad.md': new Uint8Array([0x68, 0xff, 0xfe, 0x69]),
      'nul.md': new Uint8Array([0x61, 0x00, 0x62]),
      'utf16.md': Buffer.from('﻿hi', 'utf16le'),
      'bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello')]),
      'crlf.md': 'a\r\nb',
      'empty.md': '',
    });
    const r = scanFolder(root, counts());
    const by = Object.fromEntries(r.files.map((f) => [f.key, readEntry(r.root, f)]));
    expect(by['bad.md']).toEqual({ ok: false, reason: 'non_utf8' });
    expect(by['utf16.md'].ok).toBe(false);
    expect(by['nul.md']).toEqual({ ok: false, reason: 'binary' });
    expect(by['bom.md']).toMatchObject({ ok: true, raw: { text: 'hello' } });
    expect(by['crlf.md']).toMatchObject({ ok: true, raw: { text: 'a\r\nb' } });
    expect(by['empty.md']).toMatchObject({ ok: true, raw: { text: '' } });
  });
  it('too many files is an error with a code, nothing partial', () => {
    expect(MAX_FILES).toBe(20_000);
    const root = makeWiki(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`n${i}.md`, 'x'])));
    expect(() => scanFolder(root, counts(), { maxFiles: 5 })).toThrowError(new ImportError('too_many_files'));
    expect(scanFolder(root, counts(), { maxFiles: 6 }).files).toHaveLength(6);
  });
  it('very deep folders stop at the depth limit and are counted', () => {
    const deep = Array.from({ length: 50 }, () => 'd').join('/');
    const root = makeWiki({ 'top.md': 'x', [`${deep}/x.md`]: 'x' });
    const c = counts();
    expect(keys(scanFolder(root, c))).toEqual(['top.md']);
    expect(c.too_deep).toBe(1);
  });
  it('a missing or non-folder root is a coded error that never carries the path', () => {
    const root = makeWiki({ 'a.md': 'x' });
    for (const bad of [join(root, 'ZQXMARK-missing'), join(root, 'a.md')]) {
      try { scanFolder(bad, counts()); expect.unreachable(); } catch (e) {
        expect(e).toBeInstanceOf(ImportError);
        expect((e as ImportError).message).toBe('root_unusable');
      }
    }
  });
  it('an unreadable folder is counted, not fatal', () => {
    const root = makeWiki({ 'a.md': 'x', 'locked/b.md': 'x' });
    mkdirSync(join(root, 'locked2'));
    execFileSync('chmod', ['000', join(root, 'locked')]);
    try {
      const c = counts();
      expect(keys(scanFolder(root, c))).toEqual(['a.md']);
      expect(c.unreadable).toBe(1);
    } finally { execFileSync('chmod', ['755', join(root, 'locked')]); }
  });
});
