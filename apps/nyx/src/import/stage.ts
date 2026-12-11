// Receiving an upload without trusting any of it. A multipart body is streamed (busboy) part by part into a staging folder, never held in
// memory; a zip is streamed to a file there, then read entry by entry (yauzl) with every name checked before anything is written and every byte
// counted as it is produced (the sizes a zip declares are not believed). Only note files are written; everything else is listed and left.
// Nothing here logs or puts into an error what a file is called or says: the answers are codes and numbers.
import busboy from 'busboy';
import yauzl from 'yauzl';
import { createWriteStream, promises as fsp } from 'node:fs';
import type http from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ApiError } from '../http.ts';

const MB = 1024 * 1024;
/** The largest import upload, in bytes (POST /api/imports and POST /upload/import/<token>). The edge's two upload caps in edge/routes.caddy are this
 *  number; test/edge-limits.test.ts fails if either side changes alone. */
export const UPLOAD_MAX_BYTES = 200 * MB;
export interface UploadLimits {
  maxBytes: number; // the whole upload
  maxEntries: number; // files in one upload
  maxFileBytes: number; // one file; a larger one is skipped (too_big)
  maxUncompressed: number; // a zip, all files together
  maxRatio: number; // a zip: uncompressed bytes per byte of zip, at most
  maxZipRecords: number; // every entry of a zip, folders too: more is refused before reading any
  idleMs: number; // no data for this long: the upload is dropped (408)
  maxDepth: number; // folders deep
  maxSegmentBytes: number; // one name
  maxPathBytes: number; // a whole path
  totalMs: number; // the whole body must arrive within this, however steadily it comes
  extractMs: number; // reading a zip into the folder, once it has arrived
}
export const LIMITS: UploadLimits = { maxBytes: UPLOAD_MAX_BYTES, maxEntries: 5000, maxFileBytes: 2 * MB, maxUncompressed: 500 * MB, maxRatio: 100, maxZipRecords: 20_000, idleMs: 30_000, maxDepth: 30, maxSegmentBytes: 255, maxPathBytes: 1024, totalMs: 30 * 60_000, extractMs: 120_000 };

export type SkipReason = 'hidden' | 'not_a_note' | 'too_big' | 'bad_path' | 'unreadable';
export interface Skipped { path: string; reason: SkipReason }
export interface Staged {
  mode: 'zip' | 'files';
  place: string | null; // the `place` part, as sent (not checked here)
  files: number; // every file the upload held
  notes: string[]; // staged: paths inside the staging folder, NFC, forward slashes
  skipped: Skipped[];
  duplicates: string[]; // a second file for a path already taken (same name, ignoring case and accents-as-composed)
}

// ---------------------------------------------------------------- names
const BAD_CHARS = /[\p{Cc}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;
/** Format characters (bidi controls, zero-width marks, the BOM) except the joiners that real names need (emoji sequences, Persian). */
const BAD_FORMAT = /(?![‌‍])\p{Cf}/u;
const NOTE = /\.(md|markdown|txt)$/i;
const DRIVE = /^[A-Za-z]:/;

/**
 * The path an upload entry may be staged under, or null when it must be refused (`bad_path`). Refused: empty, absolute, a drive letter, a
 * backslash, `.` or `..` or an empty part, NUL and control and format characters, a name that turns into one of those under NFKC (fullwidth dots
 * and slashes, ideographic look-alikes), and names too long for the disk. The answer is NFC with forward slashes.
 */
export function checkPath(raw: string, l: UploadLimits = LIMITS): string | null {
  if (raw === '' || raw.includes('\\') || raw.startsWith('/') || DRIVE.test(raw)) return null;
  if (BAD_CHARS.test(raw) || BAD_FORMAT.test(raw)) return null;
  const nfc = raw.normalize('NFC');
  const k = nfc.normalize('NFKC'); // what the name could turn into on another system
  for (const form of nfc === k ? [nfc] : [nfc, k]) {
    if (form.includes('\\') || form.startsWith('/') || DRIVE.test(form) || BAD_CHARS.test(form)) return null;
    const segs = form.split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..' || /^\.\.+$/.test(s.normalize('NFKC')))) return null;
  }
  const segs = nfc.split('/');
  if (segs.length > l.maxDepth || Buffer.byteLength(nfc) > l.maxPathBytes || segs.some((s) => Buffer.byteLength(s) > l.maxSegmentBytes)) return null;
  return nfc;
}

/** A name for a list the person reads: control characters never reach their screen or a terminal. Never used for anything but showing. */
export const showable = (raw: string): string => raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu, '�').slice(0, 300);

const hiddenPath = (p: string): boolean => p.split('/').some((s) => s.startsWith('.') || s === '__MACOSX' || s === 'node_modules');
const foldPath = (p: string): string => p.toLowerCase().normalize('NFC');

// ---------------------------------------------------------------- the staging folder
export class Stage {
  readonly dir: string;
  readonly filesDir: string;
  private l: UploadLimits;
  private taken = new Set<string>();
  files = 0;
  notes: string[] = [];
  skipped: Skipped[] = [];
  duplicates: string[] = [];
  /** Set when the answer has been (or is being) given: nothing may be written after it. */
  closed = false;

  constructor(dir: string, l: UploadLimits) { this.dir = dir; this.filesDir = join(dir, 'files'); this.l = l; }

  async open(): Promise<void> { await fsp.mkdir(this.filesDir, { recursive: true, mode: 0o700 }); }

  /** Counts a file and decides what to do with it: a staged path to write to, or null (listed as skipped or duplicate, nothing to write). */
  admit(raw: string, o: { bad?: boolean; display?: string; stripFirst?: boolean } = {}): string | null {
    this.assertOpen();
    if (++this.files > this.l.maxEntries) throw new ApiError(413, 'too_many_files', 'That is more files than Nyx can import at once.');
    const full = o.bad ? null : checkPath(raw, this.l);
    // A folder picker's first segment is the picked folder's own name, not part of the notes' paths. Everything is checked first, whole.
    const p = full !== null && o.stripFirst && full.includes('/') ? full.slice(full.indexOf('/') + 1) : full;
    if (p === null) { this.skipped.push({ path: showable(o.display ?? raw), reason: 'bad_path' }); return null; }
    const hidden = hiddenPath(p);
    const note = NOTE.test(p);
    if (hidden || !note) {
      this.skipped.push({ path: p, reason: hidden ? 'hidden' : 'not_a_note' });
      this.taken.add(foldPath(p)); // it still holds the name for the root rule, never for a note
      return null;
    }
    const f = foldPath(p);
    if (this.taken.has(f)) { this.duplicates.push(p); return null; }
    this.taken.add(f);
    return p;
  }

  assertOpen(): void { if (this.closed) throw new ApiError(408, 'upload_closed', 'That upload has ended.'); }

  /** The disk path for a staged name. Every name was checked; this checks again that the result is inside the folder. */
  abs(p: string): string {
    const a = resolve(this.filesDir, p);
    if (!a.startsWith(this.filesDir + sep)) throw new ApiError(400, 'bad_request', 'That upload could not be read.');
    return a;
  }

  /** Writes one note's bytes, up to maxFileBytes. Returns false (and writes nothing) when it was larger or its place on disk is taken. */
  async write(p: string, src: NodeJS.ReadableStream, onBytes?: (n: number) => void): Promise<boolean> {
    this.assertOpen();
    const a = this.abs(p);
    let over = false;
    try {
      await fsp.mkdir(dirname(a), { recursive: true, mode: 0o700 });
    } catch (e) {
      src.resume(); // a name that is a file here and a folder there
      if (['EEXIST', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG'].includes((e as NodeJS.ErrnoException).code ?? '')) { this.skipped.push({ path: p, reason: 'bad_path' }); return false; }
      throw e;
    }
    let n = 0;
    const counter = new Transform({
      transform: (chunk: Buffer, _enc, cb) => {
        try { onBytes?.(chunk.length); } catch (e) { return cb(e as Error); }
        n += chunk.length;
        if (n > this.l.maxFileBytes) over = true;
        if (over) return cb(); // keep reading (the next part follows), keep nothing
        cb(null, chunk);
      },
    });
    const ws = createWriteStream(a, { flags: 'wx', mode: 0o600 });
    try {
      await pipeline(src, counter, ws);
    } catch (e) {
      await fsp.rm(a, { force: true });
      if (e instanceof ApiError) throw e;
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') { this.skipped.push({ path: p, reason: 'bad_path' }); return false; }
      throw e;
    }
    if (over) { await fsp.rm(a, { force: true }); this.skipped.push({ path: p, reason: 'too_big' }); return false; }
    this.notes.push(p);
    return true;
  }

  result(mode: 'zip' | 'files', place: string | null): Staged {
    return { mode, place, files: this.files, notes: this.notes, skipped: this.skipped, duplicates: this.duplicates };
  }
}

// ---------------------------------------------------------------- a zip
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const openZip = (path: string): Promise<yauzl.ZipFile> => new Promise((res, rej) => {
  yauzl.open(path, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true, autoClose: false }, (e, z) => (e || !z ? rej(new ApiError(422, 'bad_zip', 'That does not look like a zip file.')) : res(z)));
});
const nextEntry = (z: yauzl.ZipFile): Promise<yauzl.Entry | null> => new Promise((res, rej) => {
  const done = (f: () => void) => { z.off('entry', onEntry); z.off('end', onEnd); z.off('error', onErr); f(); };
  const onEntry = (e: yauzl.Entry) => done(() => res(e));
  const onEnd = () => done(() => res(null));
  const onErr = () => done(() => rej(new ApiError(422, 'bad_zip', 'That zip file is damaged.')));
  z.on('entry', onEntry); z.on('end', onEnd); z.on('error', onErr);
  z.readEntry();
});
const openStream = (z: yauzl.ZipFile, e: yauzl.Entry): Promise<NodeJS.ReadableStream | null> => new Promise((res) => {
  z.openReadStream(e, (err, s) => {
    // After pipeline gives up on a lying entry, the decompressor may still push into this stream and it would emit one more error. With no
    // listener that is an uncaught exception (the whole server down). Its errors are already handled where it is read.
    s?.on('error', () => {});
    res(err || !s ? null : s);
  });
});

/** Reads a zip entry by entry into the stage. Refuses a zip that is too big once unpacked or packed too tightly (a bomb), by counting what comes out. */
export async function extractZip(zipPath: string, stage: Stage, l: UploadLimits): Promise<void> {
  const deadline = Date.now() + l.extractMs;
  const alive = () => {
    stage.assertOpen(); // never write once the answer is given
    if (Date.now() > deadline) throw new ApiError(408, 'upload_too_slow', 'Reading that zip took too long.');
  };
  const zipSize = (await fsp.stat(zipPath)).size;
  const z = await openZip(zipPath);
  try {
    if (z.entryCount > l.maxZipRecords) throw new ApiError(413, 'too_many_files', 'That zip holds more files than Nyx can import at once.');
    let out = 0;
    const count = (n: number) => {
      alive();
      out += n;
      if (out > l.maxUncompressed) throw new ApiError(413, 'too_large', 'That zip is too large once unpacked.');
      if (out > l.maxRatio * Math.max(zipSize, 1)) throw new ApiError(422, 'zip_bomb', 'That zip is packed far tighter than real notes are.');
    };
    for (let e = await nextEntry(z); e; e = await nextEntry(z)) {
      alive();
      const bytes = e.fileName as unknown as Buffer; // decodeStrings is off: the raw name, checked here
      let name: string | null;
      try { name = decoder.decode(bytes); } catch { name = null; } // not UTF-8: refused below
      if (name !== null && name.endsWith('/')) continue; // a folder
      // The Unix mode sits in the high half of the attributes. Whatever system says it made the zip, a mode that is not a plain file is refused.
      const kind = (e.externalFileAttributes >>> 16) & 0o170000;
      const special = kind !== 0 && kind !== 0o100000; // a symbolic link, a device, a pipe
      const p = stage.admit(name ?? '', { bad: special || name === null, display: name ?? bytes.toString('latin1') });
      if (p === null) continue;
      if (e.uncompressedSize > l.maxFileBytes) { stage.skipped.push({ path: p, reason: 'too_big' }); continue; }
      if (e.isEncrypted() || (e.compressionMethod !== 0 && e.compressionMethod !== 8)) { stage.skipped.push({ path: p, reason: 'unreadable' }); continue; }
      const rs = await openStream(z, e);
      if (!rs) { stage.skipped.push({ path: p, reason: 'unreadable' }); continue; }
      try {
        await stage.write(p, rs, count);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        stage.skipped.push({ path: p, reason: 'unreadable' }); // a damaged or lying entry: yauzl checks the sizes it declared
      }
    }
  } finally { z.close(); }
}

// ---------------------------------------------------------------- the multipart body
/**
 * Streams a multipart body into a new stage. Parts: `zip` (one .zip file) or `files` (many, each filename a relative path), and an optional
 * `place` field. Throws ApiError for what cannot be a good upload; the caller removes the folder.
 */
export async function receive(req: http.IncomingMessage, dir: string, l: UploadLimits, o: { onPlace?: (v: string) => Promise<void> | void } = {}): Promise<Staged> {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'multipart/form-data') throw new ApiError(415, 'unsupported_media_type', 'Send multipart/form-data.');
  const len = req.headers['content-length'];
  if (len !== undefined && (!/^\d{1,15}$/.test(len) || Number(len) > l.maxBytes + 64 * 1024)) throw new ApiError(413, 'too_large', 'That upload is too large.');

  const stage = new Stage(dir, l);
  await stage.open();
  let place: string | null = null;
  let zipPath: string | null = null;
  let sawFiles = false;
  let total = 0;
  let failure: ApiError | null = null;
  const pending: Promise<unknown>[] = [];

  let bb: busboy.Busboy;
  try {
    bb = busboy({
      headers: req.headers, defParamCharset: 'utf8', preservePath: true,
      limits: { fieldNameSize: 50, fieldSize: 2048, fields: 4, fileSize: l.maxBytes, files: l.maxEntries + 1, parts: l.maxEntries + 6, headerPairs: 30 },
    });
  } catch { throw new ApiError(400, 'bad_request', 'That is not a valid upload.'); }

  return new Promise<Staged>((resolveAll, rejectAll) => {
    let settled = false;
    let idle: NodeJS.Timeout | undefined; let whole: NodeJS.Timeout | undefined;
    const fail = (e: ApiError) => {
      if (settled) return;
      failure ??= e;
      settled = true;
      stage.closed = true;
      clearTimeout(idle); clearTimeout(whole);
      req.unpipe(bb);
      bb.destroy();
      // Reject only when nothing is still writing into the folder, so the caller can remove it for good.
      void Promise.allSettled(pending).then(() => rejectAll(e));
    };
    const kick = () => { clearTimeout(idle); idle = setTimeout(() => fail(new ApiError(408, 'upload_stalled', 'The upload stopped arriving.')), l.idleMs); idle.unref?.(); };
    kick();
    whole = setTimeout(() => fail(new ApiError(408, 'upload_too_slow', 'That upload took too long.')), l.totalMs); whole.unref?.();
    req.on('data', (b: Buffer) => {
      kick();
      total += b.length;
      if (total > l.maxBytes) fail(new ApiError(413, 'too_large', 'That upload is too large.'));
    });
    req.on('aborted', () => fail(new ApiError(400, 'bad_request', 'The upload was cut off.')));
    req.on('error', () => fail(new ApiError(400, 'bad_request', 'The upload was cut off.')));

    bb.on('field', (name, val, info) => {
      if (name !== 'place') return;
      if (info.valueTruncated || info.nameTruncated) return fail(new ApiError(400, 'bad_request', 'That field is too long.'));
      place = val;
      pending.push(Promise.resolve(o.onPlace?.(val)).catch((e) => { if (e instanceof ApiError) fail(e); else fail(new ApiError(500, 'server_error', 'Something went wrong.')); }));
    });
    bb.on('file', (name, stream, info) => {
      // First thing, before any branch or await: a part that is skipped or half-written can still be torn down (abort, stall, size limit),
      // and a stream error with no listener would take the whole server down.
      stream.on('error', () => {});
      const task = (async () => {
        if (name === 'zip') {
          if (zipPath !== null || sawFiles) { stream.resume(); throw new ApiError(400, 'bad_request', 'Send one zip, or files, not both.'); }
          zipPath = join(dir, 'upload.zip');
          await pipeline(stream, createWriteStream(zipPath, { flags: 'wx', mode: 0o600 }));
          if ((stream as unknown as { truncated?: boolean }).truncated) throw new ApiError(413, 'too_large', 'That upload is too large.');
          return;
        }
        if (name === 'files') {
          if (zipPath !== null) { stream.resume(); throw new ApiError(400, 'bad_request', 'Send one zip, or files, not both.'); }
          sawFiles = true;
          const p = stage.admit(info.filename ?? '', { stripFirst: true });
          if (p === null) { stream.resume(); return; }
          await stage.write(p, stream);
          return;
        }
        stream.resume(); // a part with a name nobody asked for
      })().catch((e) => { fail(e instanceof ApiError ? e : new ApiError(500, 'server_error', 'Something went wrong.')); });
      pending.push(task);
    });
    bb.on('filesLimit', () => fail(new ApiError(413, 'too_many_files', 'That is more files than Nyx can import at once.')));
    bb.on('partsLimit', () => fail(new ApiError(413, 'too_many_files', 'That upload has too many parts.')));
    bb.on('fieldsLimit', () => fail(new ApiError(400, 'bad_request', 'That upload has too many fields.')));
    bb.on('error', () => fail(new ApiError(400, 'bad_request', 'That is not a valid upload.')));
    bb.on('close', () => {
      clearTimeout(idle); clearTimeout(whole); // the body has arrived: only reading the zip is left, with its own budget
      void (async () => {
        try {
          await Promise.all(pending);
          if (settled) return;
          if (zipPath) await extractZip(zipPath, stage, l);
          if (settled) return;
          settled = true;
          stage.closed = true;
          resolveAll(stage.result(zipPath ? 'zip' : 'files', place));
        } catch (e) {
          if (settled) return;
          settled = true;
          stage.closed = true;
          rejectAll(e instanceof ApiError ? e : new ApiError(500, 'server_error', 'Something went wrong.'));
        }
      })();
    });
    req.pipe(bb);
  });
}
