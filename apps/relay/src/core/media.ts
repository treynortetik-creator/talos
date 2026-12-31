// Media: encrypted at rest on the volume, MIME sniffed from magic bytes, served with the sandbox headers (spec 5.4).
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  type AppCspT,
  type AttachmentRefT,
  declaredFileType,
  newId,
  storedMime,
  TEXT_FILE_TYPES,
} from '@talos-app/protocol'
import type { Clock, CryptoService, Logger, MediaStore } from '../services.ts'
import { liveMediaBlobs, mediaBlobName } from './media-blobs.ts'
import { bridgeMime, kindForMime, opensWithPageTag, sniffMime } from './sniff.ts'
import type { MediaRow, Store } from './store.ts'
import { fileSha256 } from './util.ts'
import { type DiskSpace, hasRoomFor, readDiskSpace } from './volume.ts'

export type SaveArgs = {
  id?: string
  bytes: Uint8Array
  claimedMime?: string
  /** The owner's declared real type for a text file (already checked against the allowlist); kept when the bytes are text. */
  declaredType?: string | null
  name: string
  durationMs?: number | undefined
  origin: 'app' | 'bridge'
  /** The CSP the owner approved for an MCP app page (AP2). Only the bridge's PUT sets it; a re-upload without it clears it. */
  appCsp?: AppCspT | undefined
}

/** How long a parked blob stays in `media/orphans/` before it is deleted (putting a database back can name it again). */
const ORPHAN_KEEP_MS = 14 * 86_400_000

/** What a media blob file is called on disk: `<id>.bin` (legacy), `<id>.<sha256>.bin` (current), either with `.tmp` while staged. */
const BLOB_FILE = /^md_[0-9A-HJKMNP-TV-Z]{26}(\.[0-9a-f]{64})?\.bin(\.tmp)?$/

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Flush every part before returning, so a committed row never points at bytes still in the page cache. */
function writeDurable(path: string, parts: Iterable<Uint8Array>): void {
  const fd = openSync(path, 'w')
  try {
    for (const data of parts) {
      let off = 0
      while (off < data.length) {
        const n = writeSync(fd, data, off, data.length - off)
        if (!n) throw new Error('short media write')
        off += n
      }
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export class FileMediaStore implements MediaStore {
  private dir: string
  private orphanDir: string
  /** Every folder that can hold parked blobs: `orphanDir`, and the `media-orphans/` beside media/ that builds before #2190 used. */
  private parkedDirs: string[]
  constructor(
    dataDir: string,
    private store: Store,
    private crypto: CryptoService,
    private clock: Clock,
    private log?: Logger,
    private disk: () => DiskSpace | null = () => readDiskSpace(dataDir),
  ) {
    this.dir = join(dataDir, 'media')
    // Inside media/, so parking never crosses a filesystem. Its name is not shaped like a blob's, so the sweep skips it.
    this.orphanDir = join(this.dir, 'orphans')
    this.parkedDirs = [this.orphanDir, join(dataDir, 'media-orphans')]
    mkdirSync(this.dir, { recursive: true })
    this.sweepOrphans()
  }

  /** False when storing `bytes` more would eat into the free space kept for the database: refuse the upload (507). */
  roomFor(bytes: number): boolean {
    return hasRoomFor(this.disk(), bytes)
  }

  /** The file a row's bytes are in: the name the row stores, or the legacy `<id>.bin` for a row that has none. */
  private blobPath(id: string, blobName: string | null | undefined) {
    return join(this.dir, blobName ?? `${id}.bin`)
  }

  /**
   * Startup: drops staged `.tmp` files, and parks blobs no live row names (a crash between the blob write and the row commit,
   * between the row commit and the old blob's removal, or a database restored to an older snapshot whose rows name blobs
   * `save()` already replaced) in `media/orphans/`; `settleParked` decides what happens to them there. A legacy `<id>.bin` a
   * row still uses is kept. Anything that is not shaped like one of our blob files is left alone. One file that cannot be
   * moved or removed (EACCES, EBUSY) is only disk space: it is logged and the relay still starts.
   */
  private sweepOrphans(): void {
    const live = liveMediaBlobs(this.store.db)
    for (const f of readdirSync(this.dir)) {
      if (!BLOB_FILE.test(f)) continue
      try {
        if (f.endsWith('.tmp')) rmSync(join(this.dir, f), { force: true })
        else if (!live.has(f)) this.park(f)
      } catch (e) {
        this.warn('media sweep: an orphaned blob could not be moved or removed', e)
      }
    }
    this.settleParked(live)
  }

  /**
   * The 14 days run from the parking, not from when the blob was written, so the file is stamped BEFORE it moves: a failed
   * stamp, or a crash between the two calls, leaves it in media/, and nothing is ever parked with an old time on it.
   */
  private park(f: string): void {
    const from = join(this.dir, f)
    mkdirSync(this.orphanDir, { recursive: true })
    const now = new Date(this.clock.now())
    utimesSync(from, now, now)
    renameSync(from, join(this.orphanDir, f))
  }

  /**
   * The one place a parked blob is moved back or deleted. If a live row names it and media/ has no copy, it is the row's only
   * copy (the live database was put back after a restore): it moves back, and if that fails it stays, whatever its age.
   * Any other (no row names it, or the Mac sent the same bytes again) is deleted once it has been parked for 14 days.
   */
  private settleParked(live: Set<string>): void {
    const cutoff = this.clock.now() - ORPHAN_KEEP_MS
    for (const { from, name } of this.parked()) {
      const home = join(this.dir, name)
      try {
        if (live.has(name) && !existsSync(home)) this.moveHome(from, home)
        else if (statSync(from).mtimeMs < cutoff) rmSync(from, { force: true })
      } catch (e) {
        this.warn('media sweep: a parked blob could not be moved back or removed', e)
      }
    }
  }

  /**
   * The old `media-orphans/` can be on another filesystem than media/, where a rename is refused (EXDEV): the blob is copied
   * instead, and the parked one goes only once the copy is on disk under its final name.
   */
  private moveHome(from: string, home: string): void {
    try {
      renameSync(from, home)
      return
    } catch (e) {
      if ((e as { code?: string }).code !== 'EXDEV') throw e
    }
    const tmp = `${home}.tmp`
    try {
      writeDurable(tmp, [readFileSync(from)])
      renameSync(tmp, home)
    } catch (e) {
      rmSync(tmp, { force: true })
      throw e
    }
    syncDir(this.dir)
    rmSync(from, { force: true })
  }

  private parked(): Array<{ from: string; name: string }> {
    return this.parkedDirs.flatMap((dir) => {
      try {
        return readdirSync(dir)
          .filter((f) => BLOB_FILE.test(f))
          .map((name) => ({ from: join(dir, name), name }))
      } catch (e) {
        if ((e as { code?: string }).code !== 'ENOENT')
          this.warn('media sweep: the parked blobs could not be listed', e)
        return [] // ENOENT: none parked there
      }
    })
  }

  /** Runs with the hourly retention sweep, so a relay that is never restarted settles its parked blobs too. */
  sweepParked(): void {
    this.settleParked(liveMediaBlobs(this.store.db))
  }

  /** Total size of the parked blobs, for the storage-full warning. */
  orphanBytes(): number {
    let total = 0
    for (const { from } of this.parked()) {
      try {
        total += statSync(from).size
      } catch {} // gone, or unreadable: not counted
    }
    return total
  }

  private warn(msg: string, e: unknown): void {
    this.log?.warn({ code: (e as { code?: string }).code }, msg)
  }

  /**
   * Stores bytes under `id` (or a new one). The stored MIME is the sniffed one, never the claimed one (but see `bridgeMime`).
   *
   * The blob is content-addressed (`<id>.<sha256>.bin`) and the row names it, so a reader opens exactly the file its row
   * describes. Order: stage and fsync the blob, rename it into place, fsync the directory, commit the row, then remove the old
   * blob. A failure or crash before the commit leaves the old row and the old bytes; after it, the new row and the new bytes.
   */
  save(args: SaveArgs): { ref: AttachmentRefT } {
    const id = args.id ?? newId('md')
    // the app sends a text file as application/octet-stream and names its real type apart
    const isText = args.declaredType && TEXT_FILE_TYPES.has(args.declaredType)
    const label = (isText ? args.declaredType : args.claimedMime) ?? ''
    const sniffed = textSampleMime(args, sniffMime(args.bytes, label))
    const mime =
      args.origin === 'bridge' ? bridgeMime(sniffed, args.claimedMime) : storedMime(args.declaredType ?? null, sniffed)
    if (args.appCsp && mime !== 'text/html') throw new Error('an app CSP goes only with an HTML page')
    const sha256 = fileSha256(args.bytes)
    const name = cleanName(args.name)
    const blob = this.crypto.encryptChunks(args.bytes, `media:${id}`)
    const blobName = `${id}.${sha256}.bin`
    const final = join(this.dir, blobName)
    const tmp = `${final}.tmp`
    const oldName = mediaBlobName(this.store.db, id) // undefined = a first upload, null = a legacy row
    const oldFile = oldName === undefined ? undefined : (oldName ?? `${id}.bin`)
    const ours = oldFile !== blobName // the final file is ours alone unless the old row already names it (same bytes again)
    const kind = kindForMime(mime, args.durationMs)
    try {
      writeDurable(tmp, blob)
      renameSync(tmp, final)
      syncDir(this.dir)
    } catch (e) {
      rmSync(tmp, { force: true })
      if (ours) rmSync(final, { force: true }) // no row names it; a leftover would be swept at the next start anyway
      throw e
    }
    try {
      this.store.putMediaRow({
        media_id: id,
        mime,
        name,
        size: args.bytes.length,
        sha256,
        kind,
        origin: args.origin,
        duration_ms: args.durationMs ?? null,
        app_csp: args.appCsp ?? null,
        blob_name: blobName,
      })
    } catch (e) {
      if (ours) rmSync(final, { force: true })
      throw e
    }
    this.clearVideo(id)
    // The row now names the new blob; the old one is only disk space. A failure here is cleaned at the next start.
    if (ours && oldFile !== undefined) {
      try {
        rmSync(join(this.dir, oldFile), { force: true })
      } catch {}
    }
    const ref: AttachmentRefT = {
      media_id: id,
      kind,
      role: 'attachment',
      mime,
      name,
      size: args.bytes.length,
      sha256,
      ...(args.durationMs ? { duration_ms: args.durationMs } : {}),
    }
    return { ref }
  }

  async put(args: { bytes: Uint8Array; mime: string; name: string; durationMs?: number }): Promise<AttachmentRefT> {
    if (!this.roomFor(args.bytes.length)) throw new Error('relay storage low')
    return this.save({
      bytes: args.bytes,
      claimedMime: args.mime,
      name: args.name,
      durationMs: args.durationMs,
      origin: 'bridge',
    }).ref
  }

  // One verified video per relay, at most one upload (50 MiB). A seek must still find the same live row and file.
  private video?: { id: string; stamp: string; bytes: Uint8Array; timer: unknown }

  clearVideo(id?: string): void {
    if (!this.video || (id !== undefined && this.video.id !== id)) return
    this.clock.clearTimeout(this.video.timer)
    this.video = undefined
  }

  read(id: string): { bytes: Uint8Array; row: MediaRow } | null
  read(id: string, head: boolean, range?: boolean): { bytes: Uint8Array | null; row: MediaRow } | null
  read(id: string, head = false, range = false) {
    const row = this.store.getMediaRow(id)
    if (!row || row.evicted) return null
    try {
      const path = this.blobPath(id, row.blob_name)
      const aad = `media:${id}`
      if (row.kind === 'video' && (range || (head && this.video?.id === id))) {
        // A replacement, an in-place edit or a missing file invalidates even a hit on the same content-addressed name.
        const st = statSync(path, { bigint: true })
        const stamp = `${path}:${row.sha256}:${row.size}:${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}:${st.mtimeNs}`
        const hit = this.video?.id === id && this.video.stamp === stamp ? this.video.bytes : null
        if (head && hit) return { bytes: null, row }
        if (!head) {
          this.clearVideo()
          const bytes = hit ?? this.crypto.decryptFile(path, row.size, aad, false)
          if (bytes && bytes.length <= 50 * 1024 * 1024)
            this.video = { id, stamp, bytes, timer: this.clock.setTimeout(() => this.clearVideo(), 30_000) }
          return { bytes, row }
        }
      }
      return { bytes: this.crypto.decryptFile(path, row.size, aad, head), row }
    } catch {
      this.clearVideo(id)
      return null
    }
  }

  async get(id: string) {
    const r = this.read(id)
    return r ? { bytes: r.bytes, mime: r.row.mime, name: r.row.name, sha256: r.row.sha256 } : null
  }

  async remove(id: string): Promise<void> {
    this.clearVideo(id)
    rmSync(this.blobPath(id, mediaBlobName(this.store.db, id)), { force: true })
    this.store.db.prepare('update core_media set evicted = 1 where media_id = ?').run(id)
  }

  /**
   * The sweep's first step: deletes the files of uploads made before `cutoff`, reading the database only. On a full volume that is
   * what makes room for the sweep's transaction (#2327). A row left without its file reads as gone (410), and the app asks the
   * Mac for it. A failure is left to the sweep itself, which removes the same files after its transaction and logs.
   */
  removeExpired(cutoff: number): void {
    try {
      this.removeFiles(this.store.expiredUploads(cutoff))
    } catch {}
  }

  /** Deletes the files of expired rows (the sweeper). Returns how many would not go: one bad file never keeps the others. */
  removeFiles(ids: string[]): number {
    let stuck = 0
    for (const id of ids) {
      this.clearVideo(id)
      try {
        rmSync(this.blobPath(id, mediaBlobName(this.store.db, id)), { force: true })
      } catch {
        stuck++
      }
    }
    return stuck
  }
}

/**
 * A file labelled as text (the owner's declared type, or the type the agent claims) that only mentions `<script` further
 * down, a code sample in a Markdown note, is text, not a page. Anything not labelled as text, an app page, or a document
 * that opens with a page tag keeps what `sniffMime` said.
 */
function textSampleMime(args: SaveArgs, sniffed: string): string {
  if (sniffed !== 'text/html' || args.appCsp) return sniffed
  const label = args.origin === 'bridge' ? declaredFileType(args.claimedMime) : (args.declaredType ?? null)
  return label && TEXT_FILE_TYPES.has(label) && !opensWithPageTag(args.bytes) ? 'text/plain' : sniffed
}

/** A file name safe to put in a header: no path, no control characters, at most 200 chars. */
export function cleanName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const kept = [...base]
    .filter((ch) => ch.charCodeAt(0) > 0x1f && ch.charCodeAt(0) !== 0x7f && ch !== '"')
    .join('')
    .trim()
  // at most 200 UTF-16 units, cut at a whole character: half an emoji is not a name a header or a file system can carry.
  // A long name loses the end of its stem, never its extension.
  const clip = (s: string, max: number) => {
    let out = ''
    for (const ch of s) {
      if (out.length + ch.length > max) break
      out += ch
    }
    return out
  }
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(kept)?.[0] ?? ''
  const cleaned =
    kept.length <= 200 || !ext ? clip(kept, 200) : clip(kept.slice(0, -ext.length), 200 - ext.length).trimEnd() + ext
  return cleaned.trim() || 'upload'
}

/** `Content-Disposition` value with an RFC 5987 filename. */
export function dispositionHeader(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/[\\"]/g, '_')
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

export const MEDIA_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'"

export function mediaHeaders(extra: Record<string, string>): Record<string, string> {
  return {
    // Chromium keeps a 410 forever unless told not to, and the answer flips once the Mac sends the file back.
    'Cache-Control': 'no-store',
    'Content-Security-Policy': MEDIA_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  }
}

/** Parses one `Range: bytes=a-b` spec. null = ignore the header; 'unsatisfiable' = 416. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m) return null
  const [, a, b] = m as unknown as [string, string, string]
  if (a === '' && b === '') return null
  let start: number
  let end: number
  if (a === '') {
    const suffix = Number(b)
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(a)
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1)
  }
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}
