// Media: encrypted at rest on the volume, MIME sniffed from magic bytes, served with the sandbox headers (spec 5.4).
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  type AppCspT,
  type AttachmentRefT,
  declaredFileType,
  newId,
  sha256Hex,
  storedMime,
  TEXT_FILE_TYPES,
} from '@talos-app/protocol'
import type { Clock, CryptoService, MediaStore } from '../services.ts'
import { liveMediaBlobs, mediaBlobName } from './media-blobs.ts'
import { bridgeMime, kindForMime, opensWithPageTag, sniffMime } from './sniff.ts'
import type { MediaRow, Store } from './store.ts'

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

/** Writes `data` to a new file and fsyncs it before returning, so a committed row never points at bytes still in the page cache. */
function writeDurable(path: string, data: Uint8Array): void {
  const fd = openSync(path, 'w')
  try {
    let off = 0
    while (off < data.length) off += writeSync(fd, data, off)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export class FileMediaStore implements MediaStore {
  private dir: string
  constructor(
    dataDir: string,
    private store: Store,
    private crypto: CryptoService,
    private clock: Clock,
  ) {
    this.dir = join(dataDir, 'media')
    mkdirSync(this.dir, { recursive: true })
    this.sweepOrphans()
  }

  /** The file a row's bytes are in: the name the row stores, or the legacy `<id>.bin` for a row that has none. */
  private blobPath(id: string, blobName: string | null | undefined) {
    return join(this.dir, blobName ?? `${id}.bin`)
  }

  /**
   * Startup: drops staged `.tmp` files and blobs no live row names (a crash between the blob write and the row commit, or
   * between the row commit and the old blob's removal). A legacy `<id>.bin` a row still uses is kept. Anything that is not
   * shaped like one of our blob files is left alone.
   */
  private sweepOrphans(): void {
    const live = liveMediaBlobs(this.store.db)
    for (const f of readdirSync(this.dir)) {
      if (!BLOB_FILE.test(f)) continue
      if (f.endsWith('.tmp') || !live.has(f)) rmSync(join(this.dir, f), { force: true })
    }
  }

  /**
   * Stores bytes under `id` (or a new one). The stored MIME is the sniffed one, never the claimed one (but see `bridgeMime`).
   *
   * The blob is content-addressed (`<id>.<sha256>.bin`) and the row names it, so a reader opens exactly the file its row
   * describes. Order: stage and fsync the blob, rename it into place, fsync the directory, commit the row, then remove the old
   * blob. A failure or crash before the commit leaves the old row and the old bytes; after it, the new row and the new bytes.
   */
  save(args: SaveArgs): { ref: AttachmentRefT; row: MediaRow } {
    const id = args.id ?? newId('md')
    const sniffed = textSampleMime(args, sniffMime(args.bytes, args.claimedMime))
    const mime =
      args.origin === 'bridge' ? bridgeMime(sniffed, args.claimedMime) : storedMime(args.declaredType ?? null, sniffed)
    if (args.appCsp && mime !== 'text/html') throw new Error('an app CSP goes only with an HTML page')
    const sha256 = sha256Hex(args.bytes)
    const name = cleanName(args.name)
    const blob = this.crypto.encrypt(args.bytes, `media:${id}`)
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
      this.putRow(id, { mime, name, size: args.bytes.length, sha256, kind, blobName, args })
    } catch (e) {
      if (ours) rmSync(final, { force: true })
      throw e
    }
    // The row now names the new blob; the old one is only disk space. A failure here is cleaned at the next start.
    if (ours && oldFile !== undefined) {
      try {
        rmSync(join(this.dir, oldFile), { force: true })
      } catch {}
    }
    const row = this.store.getMediaRow(id) as MediaRow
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
    return { ref, row }
  }

  private putRow(
    id: string,
    m: {
      mime: string
      name: string
      size: number
      sha256: string
      kind: ReturnType<typeof kindForMime>
      blobName: string
      args: SaveArgs
    },
  ) {
    const { args, mime, name, sha256, kind } = m
    this.store.putMediaRow({
      media_id: id,
      mime,
      name,
      size: m.size,
      sha256,
      kind,
      origin: args.origin,
      duration_ms: args.durationMs ?? null,
      app_csp: args.appCsp ?? null,
      blob_name: m.blobName,
    })
  }

  async put(args: { bytes: Uint8Array; mime: string; name: string; durationMs?: number }): Promise<AttachmentRefT> {
    return this.save({
      bytes: args.bytes,
      claimedMime: args.mime,
      name: args.name,
      durationMs: args.durationMs,
      origin: 'bridge',
    }).ref
  }

  read(id: string): { bytes: Uint8Array; row: MediaRow } | null {
    const row = this.store.getMediaRow(id)
    if (!row || row.evicted) return null
    try {
      const bytes = this.crypto.decrypt(readFileSync(this.blobPath(id, row.blob_name)), `media:${id}`)
      return { bytes, row }
    } catch {
      return null
    }
  }

  async get(id: string) {
    const r = this.read(id)
    return r ? { bytes: r.bytes, mime: r.row.mime, name: r.row.name, sha256: r.row.sha256 } : null
  }

  async remove(id: string): Promise<void> {
    rmSync(this.blobPath(id, mediaBlobName(this.store.db, id)), { force: true })
    this.store.db.prepare('update core_media set evicted = 1 where media_id = ?').run(id)
  }

  /** Called by the sweeper for rows it just marked evicted. */
  removeFiles(ids: string[]): void {
    for (const id of ids) rmSync(this.blobPath(id, mediaBlobName(this.store.db, id)), { force: true })
  }

  age(): number {
    return this.clock.now()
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
