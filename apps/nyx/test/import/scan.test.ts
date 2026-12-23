import { afterAll, describe, expect, it } from 'vitest';
import { linkSync, lstatSync, symlinkSync, unlinkSync } from 'node:fs';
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
  it('refuses ALL case-insensitive and NFC/NFD duplicates (a filesystem like APFS may hide them, so test the rule directly)', () => {
    const e = (key: string): ScanEntry => ({ key, abs: `/x/${key}`, dev: 1n, ino: 1n });
    const c = counts();
    const kept = refuseFoldedDuplicates([e('ok.md'), e('Note.md'), e('note.md'), e('Dir/a.md'), e('dir/A.md'), e('caf\u00e9.md'), e('Caf\u00e9.md'), e('solo.md')], c);
    expect(kept.map((f) => f.key)).toEqual(['ok.md', 'solo.md']);
    expect(c.case_duplicates).toBe(6);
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
});
