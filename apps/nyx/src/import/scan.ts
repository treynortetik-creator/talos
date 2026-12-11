// Walks a wiki folder and hands back the Markdown files, never leaving the folder.
// Rules: the root is resolved once (realpath) and everything is checked against that fixed path; symlinks are never
// followed (counted); hard links, FIFOs and devices are refused (counted); reads use O_NOFOLLOW and check the file
// again after opening (same inode, regular file, one link, size cap). Wiki text never goes into an error or a count.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { ImportError, bump, cmp, type Counts } from './common.ts';

export const MAX_FILES = 20_000;
export const MAX_FILE_BYTES = 1_048_576;
export const MAX_DEPTH = 40;
export const MAX_DIRS = 50_000;

export interface ScanEntry { key: string; abs: string; dev: bigint; ino: bigint }
export interface ScanResult { root: string; files: ScanEntry[] }
export interface RawNote { text: string; mtimeMs: number; birthtimeMs: number }
export type ReadFail = 'replaced' | 'hardlink' | 'too_big' | 'non_utf8' | 'binary' | 'unreadable';
export type ReadResult = { ok: true; raw: RawNote } | { ok: false; reason: ReadFail };

const MD = /\.md$/i;
const NO_DIRS = new Set(['node_modules']);
const fold = (key: string): string => key.toLowerCase().normalize('NFC');

/** All files that share a folded (case-insensitive, NFC) key are refused: we do not guess which one is meant. */
export function refuseFoldedDuplicates(files: ScanEntry[], counts: Counts): ScanEntry[] {
  const groups = new Map<string, number>();
  for (const f of files) groups.set(fold(f.key), (groups.get(fold(f.key)) ?? 0) + 1);
  const kept: ScanEntry[] = [];
  for (const f of files) {
    if (groups.get(fold(f.key))! > 1) bump(counts, 'case_duplicates');
    else kept.push(f);
  }
  return kept;
}

/** `ext`: which names are notes. Default .md only (a wiki folder); an upload also takes .markdown and .txt. */
export function scanFolder(rootInput: string, counts: Counts, opts: { maxFiles?: number; ext?: RegExp } = {}): ScanResult {
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const isMd = (name: string): boolean => (opts.ext ?? MD).test(name);
  let root: string;
  try {
    root = realpathSync.native(rootInput); // resolves a symlinked root once; everything below is checked against this string
    if (!statSync(root).isDirectory()) throw new ImportError('root_unusable');
  } catch { throw new ImportError('root_unusable'); }

  const found: ScanEntry[] = [];
  let dirs = 0;
  const walk = (dirAbs: string, rel: string[], depth: number): void => {
    if (++dirs > MAX_DIRS) throw new ImportError('too_many_folders');
    let names: string[];
    try { names = readdirSync(dirAbs); } catch { bump(counts, 'unreadable'); return; }
    names.sort(cmp);
    for (const name of names) {
      const abs = join(dirAbs, name);
      let st;
      try { st = lstatSync(abs, { bigint: true }); } catch { bump(counts, 'unreadable'); continue; }
      if (name.startsWith('.')) {
        if (st.isDirectory() || isMd(name)) bump(counts, 'hidden_skipped');
        continue;
      }
      if (st.isSymbolicLink()) { bump(counts, 'symlinks'); continue; }
      if (st.isDirectory()) {
        if (NO_DIRS.has(name)) { bump(counts, 'dirs_skipped'); continue; }
        if (depth + 1 > MAX_DEPTH) { bump(counts, 'too_deep'); continue; }
        let real: string;
        try { real = realpathSync.native(abs); } catch { bump(counts, 'unreadable'); continue; }
        if (real !== abs || !(real + sep).startsWith(root + sep)) { bump(counts, 'escaped'); continue; }
        walk(abs, [...rel, name], depth + 1);
        continue;
      }
      if (!isMd(name)) continue;
      if (!st.isFile()) { bump(counts, 'special_files'); continue; }
      if (st.nlink > 1n) { bump(counts, 'hardlinks'); continue; }
      if (found.length >= maxFiles) throw new ImportError('too_many_files');
      found.push({ key: [...rel, name].join('/').normalize('NFC'), abs, dev: st.dev, ino: st.ino });
    }
  };
  walk(root, [], 0);

  const files = refuseFoldedDuplicates(found, counts).sort((a, b) => cmp(a.key, b.key));
  bump(counts, 'files_found', found.length);
  return { root, files };
}

const decoder = new TextDecoder('utf-8', { fatal: true }); // strips a leading BOM

/** `hooks.afterRealpath` is for tests only: it runs between the path check and the final dev/ino check. */
export function readEntry(root: string, e: ScanEntry, hooks: { afterRealpath?: () => void } = {}): ReadResult {
  let fd = -1;
  try {
    fd = openSync(e.abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== e.dev || st.ino !== e.ino) return { ok: false, reason: 'replaced' };
    if (st.nlink > 1n) return { ok: false, reason: 'hardlink' };
    if (st.size > BigInt(MAX_FILE_BYTES)) return { ok: false, reason: 'too_big' };
    // O_NOFOLLOW only covers the last name: make sure no folder on the way turned into a link.
    let real: string;
    try { real = realpathSync.native(e.abs); } catch { return { ok: false, reason: 'replaced' }; }
    if (real !== e.abs || !real.startsWith(root + sep)) return { ok: false, reason: 'replaced' };
    hooks.afterRealpath?.();
    // And what the resolved path points at now must still be the very file we hold open.
    try { const again = lstatSync(real, { bigint: true }); if (!again.isFile() || again.dev !== st.dev || again.ino !== st.ino) return { ok: false, reason: 'replaced' }; } catch { return { ok: false, reason: 'replaced' }; }
    const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > MAX_FILE_BYTES) return { ok: false, reason: 'too_big' };
    }
    const bytes = buf.subarray(0, n);
    if (bytes.includes(0)) return { ok: false, reason: 'binary' };
    let text: string;
    try { text = decoder.decode(bytes); } catch { return { ok: false, reason: 'non_utf8' }; }
    return { ok: true, raw: { text, mtimeMs: Number(st.mtimeMs), birthtimeMs: Number(st.birthtimeMs) } };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ELOOP' || code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENXIO' ? 'replaced' : 'unreadable' };
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}
