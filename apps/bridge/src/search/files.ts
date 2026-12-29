// Text attachment contents in the `files` column. The LIVE bridge only, 20 files per tick
// (every 5 s, sooner while a backlog moves), never on the inbound queue. Only files in the bridge's own media folder are
// read: the sidecar `<media_id>.json` names a path, and a path that resolves outside that folder (an agent upload from
// elsewhere on the Mac) is skipped.
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, readSync, realpathSync } from 'node:fs'
import { extname, join, sep } from 'node:path'
import type { AttachmentRefT, MessageT } from '@talos-app/protocol'
import type { HistoryStore } from '../history-store.ts'
import { openResolvedNoFollow, readRegularFile } from '../safe-open.ts'
import { clean } from './columns.ts'
import { KV_HWM } from './schema.ts'

export const FILES_PER_TICK = 20
export const FILE_TICK_MS = 5000
/** The shortest pause between two passes while a backlog is moving (a reindex, a first launch). */
export const FILE_BUSY_TICK_MS = 250
/** A pass runs on the bridge's one thread: a slow one (20 files of 1 MB take about a second) earns a rest this many times as long. */
const FILE_REST = 4
export const MAX_FILE_BYTES = 1024 * 1024
export const READ_BYTES = 200 * 1024
export const KV_FILES_HWM = 'search_files_hwm_v2'
const DISCOVER_BATCH = 200
/**
 * Put between two files' texts in one column. A quoted phrase matches only tokens that sit next to each other, so a word that
 * ends one file and a word that starts the next would otherwise read as a phrase. A file that holds the word itself only splits its own phrases there.
 */
export const FILE_BREAK = 'zqxfilebreakzqx'
/** What the break was called before it stopped starting with the product's name (so a search for `talos` matched it). Rows indexed then still hold it. */
export const LEGACY_FILE_BREAK = 'talosfilebreak'
const EXTS = new Set(['.md', '.txt', '.csv', '.log', '.json', '.yaml', '.yml'])

export function isTextAttachment(a: Pick<AttachmentRefT, 'role' | 'kind' | 'mime' | 'name' | 'size'>): boolean {
  if (!a || typeof a !== 'object') return false
  if (a.role !== 'attachment' || a.kind === 'voice_note') return false
  if (a.size > MAX_FILE_BYTES) return false
  return a.mime.startsWith('text/') || a.mime === 'application/json' || EXTS.has(extname(a.name).toLowerCase())
}

export function queueFile(db: Database, ord: number, mediaId: string) {
  db.query("INSERT OR IGNORE INTO fts_files_v2 (media_id, ord, state) VALUES (?, ?, 'pending')").run(mediaId, ord)
}

/** The pause after a pass: the idle one, or a shorter one while passes still get something done. */
export function nextFileTick(moving: boolean, tookMs: number, idleMs: number = FILE_TICK_MS): number {
  return moving ? Math.min(idleMs, Math.max(FILE_BUSY_TICK_MS, tookMs * FILE_REST)) : idleMs
}

export class FileIndexer {
  constructor(
    private readonly store: HistoryStore,
    private readonly mediaDir: string,
  ) {}

  /**
   * Finds new text attachments (by message order) and indexes up to 20 pending ones. Returns true while another pass now
   * would get further: messages are left to look through, or files are pending and this pass settled at least one. Files
   * that all wait for their message to be indexed return false (the indexer has to run first).
   */
  tick(): boolean {
    const more = this.discover()
    const db = this.store.db
    const rows = db
      .query("SELECT media_id, ord FROM fts_files_v2 WHERE state = 'pending' ORDER BY ord LIMIT ?")
      .all(FILES_PER_TICK) as Array<{ media_id: string; ord: number }>
    const mark = db.query("UPDATE fts_files_v2 SET state = ? WHERE ord = ? AND media_id = ? AND state = 'pending'")
    let settled = false
    for (let i = 0; i < rows.length; ) {
      const ord = rows[i].ord
      const ids: string[] = []
      while (rows[i]?.ord === ord) ids.push(rows[i++].media_id)
      const hwm = Number(this.store.kvGet(KV_HWM) ?? 0) || 0
      const indexed = db.query('SELECT 1 FROM msg_fts_v2 WHERE rowid = ?').get(ord)
      if (!indexed && ord > hwm) continue
      settled = true
      const files = ids.map((id) => ({ id, text: indexed ? this.read(id, this.ownRef(ord, id)) : null }))
      db.transaction(() => {
        // A wipe or edit during the reads can remove some or all of the queued files.
        const texts: string[] = []
        for (const { id, text } of files) {
          const changed = mark.run(text === null ? 'skipped' : 'done', ord, id).changes
          if (changed && text !== null) texts.push(text)
        }
        if (!texts.length) return
        // A shared page's files are page material: their text goes where owner-only search cannot reach it. Read inside the
        // write transaction, so an edit that turns the message into a share cannot land between the read and the write.
        const shared = db
          .query("SELECT json_type(json, '$.share_content') AS t FROM messages WHERE ord = ?")
          .get(ord) as { t: string | null } | null
        const col = shared?.t === 'object' ? 'share_files' : 'files'
        const separator = `\n${FILE_BREAK}\n`
        const text = texts.join(separator)
        // Empty files add a break only after the column has some text.
        let start = 0
        while (texts[start] === '') start++
        db.query(
          `UPDATE msg_fts_v2 SET ${col} = CASE WHEN ${col} = '' THEN ? ELSE ${col} || char(10) || '${FILE_BREAK}' || char(10) || ? END WHERE rowid = ?`,
        ).run(text.slice(start * separator.length), text, ord)
      }).immediate()
    }
    if (more) return true
    return settled && db.query("SELECT 1 FROM fts_files_v2 WHERE state = 'pending' LIMIT 1").get() !== null
  }

  /**
   * Queues the text attachments of the next batch of messages. Returns true when more messages lie beyond it. The mark, the
   * rows, the queue and the new mark are ONE write transaction (BEGIN IMMEDIATE), as in the indexer's reconcile: a reindex in
   * another process that wipes the index either comes first (this pass starts over from message 1) or comes after and wipes
   * this pass too. A stale mark saved over its wipe would leave every file below that mark out until the next rebuild.
   */
  private discover(): boolean {
    const db = this.store.db
    // one row past the batch, only to know whether there is more
    const next = (limit: number) =>
      db
        .query('SELECT ord, json FROM messages WHERE ord > ? ORDER BY ord LIMIT ?')
        .all(Number(this.store.kvGet(KV_FILES_HWM) ?? 0) || 0, limit) as Array<{ ord: number; json: string }>
    // a cheap look with no lock: an idle pass takes no write lock
    if (!next(1).length) return false
    return db
      .transaction((): boolean => {
        const found = next(DISCOVER_BATCH + 1)
        const rows = found.slice(0, DISCOVER_BATCH)
        const last = rows[rows.length - 1]
        if (!last) return false
        for (const r of rows) {
          let msg: MessageT
          try {
            msg = JSON.parse(r.json) as MessageT
          } catch {
            continue
          }
          for (const a of Array.isArray(msg?.attachments) ? msg.attachments : []) {
            // one malformed stored attachment must not abort the batch or hold back the high-water mark
            try {
              if (isTextAttachment(a) && typeof a.media_id === 'string') queueFile(db, r.ord, a.media_id)
            } catch {}
          }
        }
        this.store.kvSet(KV_FILES_HWM, String(last.ord))
        return found.length > rows.length
      })
      .immediate()
  }

  /** The attachment's own hash and size from the bridge-owned history row (messages.json), or null when the row has none. */
  private ownRef(ord: number, mediaId: string): { sha256: string; size: number } | null {
    try {
      const row = this.store.db.query('SELECT json FROM messages WHERE ord = ?').get(ord) as { json: string } | null
      if (!row) return null
      const msg = JSON.parse(row.json) as MessageT
      const a = (Array.isArray(msg?.attachments) ? msg.attachments : []).find((x) => x?.media_id === mediaId)
      if (!a || typeof a.sha256 !== 'string' || !Number.isSafeInteger(a.size) || a.size < 0) return null
      return { sha256: a.sha256.toLowerCase(), size: a.size }
    } catch {
      return null
    }
  }

  /**
   * The first 200 KB as text, or null when the file is missing, outside the media folder, too big, binary, or not the bytes
   * the attachment's own row names. The decision is on the BYTES: the whole file is read through the one open handle and
   * hashed, and it is indexed only if its sha256 and size are the row's. A hard link that carries an outside file in under a
   * media name, however it is linked, unlinked or relinked around this read, has other bytes and is refused; bytes whose hash
   * is the attachment's own reveal nothing new. The row is the bridge's (history.sqlite, outside the media folder), and its
   * hash was made over the bytes the bridge itself wrote or uploaded, so the sidecar (inside the media folder) is not trusted for it.
   */
  private read(mediaId: string, want: { sha256: string; size: number } | null): string | null {
    try {
      if (!want || !/^md_[0-9A-HJKMNP-TV-Z]{26}$/.test(mediaId)) return null
      const meta = join(this.mediaDir, `${mediaId}.json`)
      // read through the safe handle: a named pipe as the sidecar must not freeze the tick
      const raw = readRegularFile(meta, 64 * 1024)
      if (!raw) return null
      const { path } = JSON.parse(raw.toString('utf8')) as { path?: string }
      if (!path || !existsSync(path)) return null
      const real = realpathSync(path)
      const root = realpathSync(this.mediaDir) + sep
      if (!real.startsWith(root)) return null
      // O_NONBLOCK: a named pipe in the media folder must not freeze the bridge waiting for a writer (the fstat refuses it)
      const fd = openResolvedNoFollow(real, constants.O_NONBLOCK)
      try {
        const st = fstatSync(fd)
        if (!st.isFile() || st.size > MAX_FILE_BYTES || st.size !== want.size) return null
        // one extra byte so a file that grew after the fstat is seen
        const buf = Buffer.alloc(st.size + 1)
        let total = 0
        for (;;) {
          const n = readSync(fd, buf, total, buf.length - total, total)
          if (n === 0) break
          total += n
          if (total === buf.length) break
        }
        if (total !== want.size || createHash('sha256').update(buf.subarray(0, total)).digest('hex') !== want.sha256)
          return null
        const head = buf.subarray(0, Math.min(total, READ_BYTES))
        // A UTF-16 byte-order mark says the zero bytes are text: decode by it before the binary check.
        if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
          return clean(head.subarray(2, 2 + ((head.length - 2) & ~1)).toString('utf16le'))
        }
        if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
          const body = Buffer.from(head.subarray(2, 2 + ((head.length - 2) & ~1)))
          return clean(body.swap16().toString('utf16le'))
        }
        if (head.subarray(0, 4096).includes(0)) return null // binary
        return clean(head.toString('utf8'))
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }
}
