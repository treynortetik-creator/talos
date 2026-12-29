// The memory browser: read-only tree, chunked notes and FTS5 search over the folders listed in
// memory.json. Nothing here ever writes under the agent dir. Logs carry ids and counts only, never names or text.
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readSync, rmSync, watch } from 'node:fs'
import {
  buildFtsQuery,
  editableDocument,
  type FrameOf,
  MAX_FRAME_BYTES,
  MEMORY_FRAME_SLACK,
  MEMORY_LINKS_MAX_BYTES,
  type MemoryEntryT,
  type MemoryHitT,
  type MemoryLinkT,
  type MemoryRootInfoT,
  type MessageRefT,
} from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import { openWatch, type WatchQueue } from '../fs-watch.ts'
import type { Logger } from '../log.ts'
import { applyDurableSync } from '../sqlite-sync.ts'
import { applySqliteTestSeam } from '../sqlite-test-seam.ts'
import { type MemoryService, ReadError } from '../v2-seams.ts'
import { loadMemoryConfig, type MemoryConfig, memoryIndexPath, memoryJsonMtime } from './config.ts'
import { type GraphBody, graphPage, graphSteps, type WholeGraph } from './graph.ts'
import { isOwnNote } from './note-group.ts'
import { atOnce, inPieces, type Steps } from './pieces.ts'
import { asText, MemoryScope, type Opened, readCapped } from './scope.ts'
import { capLinks, extractLinks, resolveLinks, titleOf } from './text.ts'

export const MAX_FILES = 20_000
export const MAX_TEXT_BYTES = 200 * 1024 * 1024
export const POLL_MS = 5 * 60_000
const WATCH_STAT_MS = 1000
const WATCH_STAT_MAX_MS = 60_000
/** The look rests this many times as long as it took, so a big notes folder costs a thousandth of a core at most. */
const WATCH_STAT_REST = 1000
const WATCH_STAT_FOLDERS = 2000
export const WATCH_DEBOUNCE_MS = 2000
const FRAME_BUDGET = MAX_FRAME_BYTES - MEMORY_FRAME_SLACK
const LIST_PAGE_MAX = 20_000
const SNIPPET_MAX = 320

type Body<T extends 'memory.listing' | 'memory.file' | 'memory.results'> = Awaited<
  ReturnType<
    T extends 'memory.listing'
      ? MemoryService['tree']
      : T extends 'memory.file'
        ? MemoryService['read']
        : MemoryService['search']
  >
>

type RefreshSlot = { running: Promise<void> | null; again: boolean }
type BuiltGraph = { scope: MemoryScope; body: WholeGraph; stamp: string }
type Info = { size: number; mtimeMs: number; title: string }
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8')
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/** Digest of the whole open file (the wire's `sha256`), read in chunks; the open already refuses files past the exposure cap. */
function wholeFileSha(o: Opened): string {
  const h = createHash('sha256')
  const chunk = Buffer.alloc(64 * 1024)
  let at = 0
  for (;;) {
    const n = readSync(o.fd, chunk, 0, chunk.length, at)
    if (n <= 0) break
    h.update(chunk.subarray(0, n))
    at += n
  }
  return h.digest('hex')
}
const mimeOf = (p: string) =>
  /\.(md|markdown)$/i.test(p) ? 'text/markdown' : /\.html?$/i.test(p) ? 'text/html' : 'text/plain'
const isoOf = (ms: number) => new Date(ms).toISOString()
/** Stands in for the envelope (`v`, `id`, `ts`, `type`, `request_id`) when measuring a frame. */
const ENVELOPE = { v: 1, id: '0'.repeat(26), ts: '2026-01-01T00:00:00.000Z', request_id: '0'.repeat(26) }

export type MemoryServiceOptions = {
  home: string
  clock: Clock
  log: Logger
  /** The live `config.memory_browser` (the phone's off switch). */
  switchOn: () => boolean
  /** `fs.watch` on the roots (default on). Off = only the 5-minute poll. */
  watch?: boolean
  debounceMs?: number
  pollMs?: number
  /** Where the index file is (default: memory-index.sqlite in the app home). `reindex` builds its new copy elsewhere. */
  indexPath?: string
  /** Test seam: called with the running count after each note is indexed; a throw simulates a failure partway. */
  afterNoteIndexed?: (n: number) => void
  /** Test seam: the index text cap (default MAX_TEXT_BYTES). */
  maxTextBytes?: number
  /** Test seam: opens a watch (default `fs.watch`); a test gives one that misses a change. */
  watchFn?: typeof watch
  /** The bridge's queue of folder watches; without one a watch opens at once. */
  watches?: WatchQueue | undefined
}

/** Notes written per commit while indexing; the build also commits and yields after YIELD_BYTES of text. */
export const MEMORY_INDEX_BATCH = 100
/** Yield to the event loop (and commit) after this many indexed bytes as well as every MEMORY_INDEX_BATCH notes. */
const YIELD_BYTES = 2 * 1024 * 1024
const MEM_FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(title, body,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')`
/** Bump to force every install to rebuild its search index once. */
const INDEX_VERSION = 6

/** Replaces the live index's rows with the ones in the finished index file `from`, in one transaction. */
function swapIndex(live: Database, from: string) {
  live.exec('PRAGMA busy_timeout = 5000')
  live.query('ATTACH DATABASE ? AS fresh').run(from)
  try {
    live.transaction(() => {
      live.exec('DROP TABLE IF EXISTS mem_fts; DELETE FROM idx_files;')
      live.exec(MEM_FTS_DDL)
      live.exec(
        'INSERT INTO idx_files (id, root, path, size, mtime_ms, title, prefix_bytes) SELECT id, root, path, size, mtime_ms, title, prefix_bytes FROM fresh.idx_files',
      )
      live.exec('INSERT INTO mem_fts (rowid, title, body) SELECT rowid, title, body FROM fresh.mem_fts')
    })()
  } finally {
    live.exec('DETACH DATABASE fresh')
  }
}

/** A new entry changes its parent directory, even when the recursive watch drops its event. */
function directoryStamp(dir: string, sampledAt?: number) {
  try {
    const { ino, mtimeNs, mtimeMs, ctimeNs } = lstatSync(dir, { bigint: true })
    // A second entry can share this stamp on a disk that rounds times to seconds. Check again after the walk.
    if (sampledAt !== undefined) {
      const age = sampledAt - Number(mtimeMs)
      if (age >= 0 && age < 1000) return 'recent'
    }
    return `${ino}:${mtimeNs}:${ctimeNs}`
  } catch {
    return null
  }
}

export class MemoryBrowser implements MemoryService {
  available = false
  private db: Database | null = null
  private cfg: MemoryConfig | null = null
  private cfgError: string | null = null
  private cfgSeenMtime = -1
  private scope: MemoryScope | null = null
  private files = new Map<string, Map<string, Info>>()
  private truncatedRoots = new Set<string>()
  private watchers: Array<{ close(): void }> = []
  private directoryStamps = new Map<string, string | null>()
  private statTimer: unknown = null
  private debounce: unknown = null
  private pollTimer: unknown = null
  private readonly scan: RefreshSlot = { running: null, again: false }
  private readonly index: RefreshSlot = { running: null, again: false }
  private stopped = false
  private skippedByTextLimit = 0
  private indexing = false
  /** Why the last indexing run did not finish, or null when it did. */
  private indexError: string | null = null
  private cache: { key: string; buf: Buffer; sha: string; fullSize: number } | null = null

  constructor(private readonly o: MemoryServiceOptions) {
    this.available = this.openIndex()
    if (!this.available) return
    this.syncConfig(true)
    this.armPoll()
  }

  // ---- lifecycle ---------------------------------------------------------------------------------------------------

  /** Resolves when the walk and the content indexing of the last refresh have finished (tests, `memory reindex`). */
  async idle(): Promise<void> {
    while (this.scan.running || this.index.running) await (this.scan.running ?? this.index.running)
  }

  stop() {
    this.stopped = true
    this.closeWatchers()
    if (this.debounce) this.o.clock.clearTimeout(this.debounce)
    if (this.pollTimer) this.o.clock.clearTimeout(this.pollTimer)
    this.debounce = this.pollTimer = null
    try {
      this.db?.close()
    } catch {
      // already closed
    }
    this.db = null
  }

  private openIndex(): boolean {
    try {
      const db = new Database(this.o.indexPath ?? memoryIndexPath(this.o.home), { create: true })
      db.exec('PRAGMA journal_mode = WAL')
      applyDurableSync(db) // the product's syncing (sqlite-sync.ts), before the test seam can lower it
      applySqliteTestSeam(db) // nothing outside the bridge's tests (sqlite-test-seam.ts)
      // the FTS5 probe: the system SQLite may lack it
      db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.mem_probe USING fts5(x)')
      db.exec('DROP TABLE temp.mem_probe')
      // Rebuild old indexes so unchanged notes pick up the current title rules and indexed prefix length.
      const ver = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
      if (ver < INDEX_VERSION) {
        // DROP and recreate, not row-by-row DELETE (which tokenizes every row, a multi-second stall at boot)
        db.transaction(() => {
          db.exec('DROP TABLE IF EXISTS mem_fts; DROP TABLE IF EXISTS idx_files;')
          db.exec(`CREATE TABLE idx_files (
            id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
            mtime_ms REAL NOT NULL, title TEXT NOT NULL, prefix_bytes INTEGER NOT NULL DEFAULT -1, UNIQUE(root, path))`)
          db.exec(MEM_FTS_DDL)
          db.exec(`PRAGMA user_version = ${INDEX_VERSION}`)
        })()
      }
      // where each root's folder really was when its rows were indexed (set-root can point it at another folder)
      db.exec('CREATE TABLE IF NOT EXISTS idx_roots (root TEXT PRIMARY KEY, dir TEXT NOT NULL)')
      this.db = db
      return true
    } catch (e) {
      this.o.log.warn('memory index unavailable', { error: (e as Error).message })
      return false
    }
  }

  /** Returns true when it reloads memory.json and refreshes the scope, watchers and index. */
  private syncConfig(force = false): boolean {
    const m = memoryJsonMtime(this.o.home)
    const changed = m !== this.cfgSeenMtime
    if (!force && !changed) return false
    this.cfgSeenMtime = m
    const r = loadMemoryConfig(this.o.home)
    this.closeWatchers()
    if (!r.ok) {
      this.cfg = null
      this.scope = null
      const error = r.missing ? null : r.message
      this.files.clear()
      if (error && (changed || error !== this.cfgError)) this.o.log.warn('memory.json is not usable', { error })
      this.cfgError = error
      return true
    }
    this.cfg = r.config
    this.cfgError = null
    this.scope = new MemoryScope(r.config)
    this.files = new Map()
    if (r.config.enabled) {
      this.walkNow()
      this.armWatch()
      this.kick()
    }
    return true
  }

  enabled(): boolean {
    if (!this.available || this.stopped) return false
    this.syncConfig()
    return Boolean(this.cfg?.enabled && this.o.switchOn())
  }

  // ---- index freshness ---------------------------------------------------------------------------------------------

  private armWatch() {
    if (this.o.watch === false || !this.scope) return
    for (const r of this.scope.roots) {
      const open = () => {
        try {
          const w = (this.o.watchFn ?? watch)(r.dir, { recursive: true }, () => this.schedule())
          w.on('error', () => {})
          return w
        } catch (e) {
          this.o.log.warn('memory watch failed; directory polling still runs', { error: (e as Error).message })
          return { close() {} }
        }
      }
      // Catch edits made between the first walk and the watch opening, including in-place edits to existing notes.
      this.watchers.push(openWatch(this.o.watches, open, () => this.schedule()))
    }
    if (this.scope.roots.length > 0) this.armDirectoryPoll()
  }
  private armDirectoryPoll(delay = WATCH_STAT_MS) {
    this.statTimer = this.o.clock.setTimeout(() => {
      if (!this.o.switchOn() || this.debounce !== null) {
        // a walk is due: look again soon after it, not a full rest later
        this.armDirectoryPoll(this.debounce !== null ? WATCH_STAT_MS : delay)
        return
      }
      const start = this.o.clock.now()
      for (const [dir, stamp] of this.directoryStamps) {
        if (directoryStamp(dir) !== stamp) {
          this.schedule()
          break
        }
      }
      const rest = (this.o.clock.now() - start) * WATCH_STAT_REST
      this.armDirectoryPoll(Math.min(Math.max(rest, WATCH_STAT_MS), WATCH_STAT_MAX_MS))
    }, delay)
  }
  private closeWatchers() {
    if (this.statTimer !== null) this.o.clock.clearTimeout(this.statTimer)
    this.statTimer = null
    this.directoryStamps.clear()
    for (const w of this.watchers) w.close()
    this.watchers = []
  }
  private schedule() {
    if (this.stopped) return
    if (this.debounce) this.o.clock.clearTimeout(this.debounce)
    this.debounce = this.o.clock.setTimeout(() => {
      this.debounce = null
      this.kick(true)
    }, this.o.debounceMs ?? WATCH_DEBOUNCE_MS)
  }
  private armPoll() {
    this.pollTimer = this.o.clock.setTimeout(() => {
      if (this.stopped) return
      // A missing folder can return without changing memory.json.
      const reloaded = this.syncConfig(this.cfgError !== null)
      if (!reloaded && this.cfg?.enabled) this.kick(true)
      this.armPoll()
    }, this.o.pollMs ?? POLL_MS)
  }

  private walkNow() {
    if (this.scope) atOnce(this.walkSteps(this.scope))
  }

  private *walkSteps(scope: MemoryScope): Steps<void> {
    const next = new Map<string, Map<string, Info>>()
    let changed = scope.roots.length !== this.files.size
    const stamps = new Map<string, string | null>()
    const truncated = new Set<string>()
    const perRoot = Math.floor(WATCH_STAT_FOLDERS / scope.roots.length)
    let total = 0
    for (const root of scope.roots) {
      let sampled = 0
      const sample =
        this.o.watch === false
          ? undefined
          : (dir: string) => {
              if (sampled++ < perRoot) stamps.set(dir, directoryStamp(dir, this.o.clock.now()))
            }
      const w = yield* scope.walkSteps(root, Math.max(0, MAX_FILES - total), sample)
      total += w.files.length
      if (w.truncated) truncated.add(root.id)
      const prev = this.files.get(root.id)
      if (w.files.length !== prev?.size) changed = true
      const m = new Map<string, Info>()
      for (const f of w.files) {
        const old = prev?.get(f.path)
        if (old && old.size === f.size && old.mtimeMs === f.mtimeMs) m.set(f.path, old)
        else {
          changed = true
          m.set(f.path, { size: f.size, mtimeMs: f.mtimeMs, title: '' })
        }
      }
      next.set(root.id, m)
    }
    this.directoryStamps = stamps
    this.truncatedRoots = truncated
    if (changed) this.files = next
    // A private marker could have come and gone between walks.
    if (this.graphCache?.filtered) this.graphCache = null
  }

  private kick(scan = false) {
    const scope = this.scope
    const stale = () => this.stopped || (scan && this.syncConfig()) || !this.cfg?.enabled || this.scope !== scope
    if (!scope || stale()) return
    const slot = scan ? this.scan : this.index
    if (slot.running) {
      slot.again = true
      return
    }
    slot.running = (scan ? inPieces(this.walkSteps(scope), stale) : this.indexAll())
      .then(() => {
        if (!scan) this.indexError = null
        else if (!stale()) this.kick()
      })
      .catch((e) => {
        this.indexError = (e as Error).message || 'unknown error'
        this.o.log.warn('memory indexing failed', { error: this.indexError })
      })
      .finally(() => {
        slot.running = null
        if (slot.again && !this.stopped) {
          slot.again = false
          this.kick(scan)
        }
      })
  }

  /**
   * Brings `idx_files` / `mem_fts` in line with the walk, in small batches so the event loop stays free. Each batch is ONE
   * write transaction, committed before the yield: every commit waits for a full sync (sqlite-sync.ts), so one commit per note
   * would make a large build wait for thousands of them. A note's row and its text are always in the same commit; a failure
   * rolls back the batch it was in and keeps the ones before it.
   */
  private async indexAll(): Promise<void> {
    const db = this.db
    const scope = this.scope
    if (!db || !scope || this.stopped) return
    this.skippedByTextLimit = 0
    this.indexing = true
    let open = false
    const write = (fn: () => void) => {
      if (!open) {
        db.exec('BEGIN IMMEDIATE')
        open = true
      }
      fn()
    }
    const commit = () => {
      if (!open) return
      db.exec('COMMIT')
      open = false // only once COMMIT has returned
    }
    try {
      const have = new Map<
        string,
        { id: number; size: number; mtime_ms: number; title: string; prefix_bytes: number }
      >()
      for (const r of db
        .query('SELECT id, root, path, size, mtime_ms, title, prefix_bytes FROM idx_files')
        .all() as Array<{
        id: number
        root: string
        path: string
        size: number
        mtime_ms: number
        prefix_bytes: number
        title: string
      }>)
        have.set(`${r.root}\0${r.path}`, r)
      const del = db.prepare('DELETE FROM idx_files WHERE id = ?')
      const delFts = db.prepare('DELETE FROM mem_fts WHERE rowid = ?')
      // A root whose folder moved keeps no rows: matching path, size and mtime in the new folder prove nothing.
      const dirOf = new Map<string, string>()
      for (const r of db.query('SELECT root, dir FROM idx_roots').all() as Array<{ root: string; dir: string }>)
        dirOf.set(r.root, r.dir)
      const upRoot = db.prepare(
        'INSERT INTO idx_roots (root, dir) VALUES (?, ?) ON CONFLICT(root) DO UPDATE SET dir = excluded.dir',
      )
      for (const r of scope.roots) {
        if (dirOf.get(r.id) === r.dir) continue
        for (const [key, row] of have) {
          if (!key.startsWith(`${r.id}\0`)) continue
          write(() => {
            del.run(row.id)
            delFts.run(row.id)
          })
          have.delete(key)
        }
        write(() => upRoot.run(r.id, r.dir))
      }
      // gone, or no longer visible (an exclude was added, a .talos-private appeared)
      for (const [key, r] of have) {
        const [root, path] = key.split('\0') as [string, string]
        if (!this.files.get(root)?.has(path)) {
          write(() => {
            del.run(r.id)
            delFts.run(r.id)
          })
          have.delete(key)
        }
      }
      const maxBytes = (this.cfg?.max_file_kb ?? 512) * 1024
      let textBytes = 0
      let n = 0
      let sinceYield = 0
      let deletes = 0
      // deletes count toward the batch too, so a bulk change past the cap does not hold one transaction open without a yield
      const afterDelete = async () => {
        if (++deletes % MEMORY_INDEX_BATCH !== 0) return
        commit()
        await new Promise((r) => setImmediate(r))
      }
      const insFts = db.prepare('INSERT INTO mem_fts (rowid, title, body) VALUES (?, ?, ?)')
      const upIdx = db.prepare(
        'INSERT INTO idx_files (root, path, size, mtime_ms, title, prefix_bytes) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(root, path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, title = excluded.title, prefix_bytes = excluded.prefix_bytes RETURNING id',
      )
      for (const [rootId, m] of this.files) {
        let warnedAboutCap = false
        for (const [path, info] of m) {
          if (this.stopped) return
          const old = have.get(`${rootId}\0${path}`)
          const prefixBytes = Math.min(info.size, maxBytes)
          if (old && old.size === info.size && old.mtime_ms === info.mtimeMs && old.prefix_bytes === prefixBytes) {
            if (info.title !== old.title) this.titleGen++
            info.title = old.title
            textBytes += prefixBytes
            continue
          }
          if (textBytes >= (this.o.maxTextBytes ?? MAX_TEXT_BYTES)) {
            // changed but not re-indexable under the cap: its old row must not keep serving old text
            if (old) {
              write(() => {
                del.run(old.id)
                delFts.run(old.id)
              })
              await afterDelete()
              if (this.stopped) return
            }
            this.skippedByTextLimit++
            if (!warnedAboutCap) {
              this.o.log.warn('memory index text cap reached; skipping new text', { root: rootId })
              warnedAboutCap = true
            }
            continue
          }
          const loaded = this.loadFile(scope, rootId, path, maxBytes)
          if (!loaded) {
            // not shown after all: drop it from listings too, and from search (an old row would keep serving old text)
            m.delete(path)
            this.titleGen++
            if (old) {
              write(() => {
                del.run(old.id)
                delFts.run(old.id)
              })
              await afterDelete()
              if (this.stopped) return
            }
            continue
          }
          const text = loaded.buf.toString('utf8')
          const title = titleOf(text, path.split('/').pop() as string)
          if (info.title !== title) this.titleGen++
          info.title = title
          textBytes += Buffer.byteLength(text)
          // the same transaction: a kill between the row and its text would leave a row that claims the note is indexed
          write(() => {
            const row = upIdx.get(rootId, path, info.size, info.mtimeMs, title, prefixBytes) as { id: number }
            delFts.run(row.id)
            insFts.run(row.id, title, text)
          })
          n++
          this.o.afterNoteIndexed?.(n)
          sinceYield += Buffer.byteLength(text)
          if (n % MEMORY_INDEX_BATCH === 0 || sinceYield >= YIELD_BYTES) {
            sinceYield = 0
            commit()
            await new Promise((r) => setImmediate(r))
          }
        }
      }
      commit()
    } finally {
      // a failure (or a stop) partway: the batch it was in goes, whole; the batches before it stay. Asked of SQLite itself, not
      // the flag: a COMMIT that failed, or a statement after which SQLite rolled back on its own, leaves the two apart.
      try {
        if (db.inTransaction) db.exec('ROLLBACK')
      } catch {
        // the index was closed by stop()
      }
      this.indexing = false
    }
  }

  /**
   * `talos-app memory reindex`: rebuild the index. The new one is built in a file beside the live one, then swapped in
   * one transaction, so a search from the running bridge sees the old index until the new one is complete, never an
   * empty one.
   */
  async reindex() {
    const live = this.db
    if (live) {
      // unique per rebuild so overlapping reindexes never share (or clean up) each other's file
      const scratch = `${this.o.indexPath ?? memoryIndexPath(this.o.home)}.new-${process.pid}-${randomUUID()}`
      const clear = () => {
        for (const ext of ['', '-wal', '-shm']) rmSync(scratch + ext, { force: true })
      }
      clear()
      const fresh = new MemoryBrowser({ ...this.o, indexPath: scratch, watch: false, switchOn: () => true })
      try {
        if (!fresh.available) {
          throw new Error('The new index could not be opened, so nothing was rebuilt. The old index was kept.')
        }
        await fresh.idle()
        // swap only a build that finished: it had a folder to read and no run stopped partway
        if (fresh.indexError !== null || !fresh.scope) {
          throw new Error(
            `The rebuild stopped partway (${fresh.indexError ?? 'the notes folder could not be read'}). The old index was kept.`,
          )
        }
        swapIndex(live, scratch)
      } finally {
        fresh.stop()
        clear()
      }
    }
    this.cfgSeenMtime = -1
    this.syncConfig(true)
    this.walkNow()
    this.kick()
    await this.idle()
    return { indexed: this.count() - this.skippedByTextLimit, skipped: this.skippedByTextLimit }
  }
  count(): number {
    let n = 0
    for (const m of this.files.values()) n += m.size
    return n
  }
  /** For `memory show`: counts per root, the first 20 paths, and whether a cap cut the walk short. */
  exposure(): { id: string; label: string; files: number; first: string[]; truncated: boolean }[] {
    return (this.cfg?.roots ?? []).map((r) => {
      const m = this.files.get(r.id)
      return {
        id: r.id,
        label: r.label,
        files: m?.size ?? 0,
        first: [...(m?.keys() ?? [])].sort().slice(0, 20),
        truncated: this.truncatedRoots.has(r.id),
      }
    })
  }

  // ---- reads -------------------------------------------------------------------------------------------------------

  private need(): MemoryScope {
    if (!this.available || !this.scope || !this.enabled())
      throw new ReadError('memory_off', 'The memory browser is off.')
    return this.scope
  }
  private notFound(): never {
    throw new ReadError('memory_not_found', 'That note is not available.')
  }

  private graphCache: {
    files: Map<string, Map<string, Info>>
    gen: number
    graph: BuiltGraph
    filtered: boolean
  } | null = null
  private graphBuild: Promise<BuiltGraph | undefined> | null = null
  /** Indexing can change a title or drop a note without replacing the map. */
  private titleGen = 0

  /** One page of the graph. A cursor from before the notes changed gets the first page again. */
  async graph(cursor?: string): Promise<GraphBody> {
    const [was, at] = cursor?.split('.') ?? []
    const offset = Number(at ?? 0)
    for (;;) {
      const scope = this.need()
      const c = this.graphCache
      let graph = c?.files === this.files && c.gen === this.titleGen ? c.graph : undefined
      if (!graph) {
        this.graphBuild ??= this.wholeGraph(scope).finally(() => {
          this.graphBuild = null
        })
        graph = await this.graphBuild
        if (!graph || graph.scope !== this.need()) continue
      }
      const { body, stamp } = graph
      const from = was === stamp && offset < body.nodes.length ? offset : 0
      const page = graphPage(body, stamp, from)
      // After the last pause, check both the page and any earlier notes its links name.
      const allowed = (n: WholeGraph['nodes'][number]) => graph.scope.allowed(body.roots[n.r]?.id ?? '', n.p)
      const earlier = new Set(page.edges.flat().filter((i) => i < from))
      if (page.nodes.every(allowed) && [...earlier].every((i) => allowed(body.nodes[i]!))) return page
      this.graphCache = null
    }
  }

  private async wholeGraph(scope: MemoryScope) {
    const files = this.files
    const gen = this.titleGen
    const stamps = this.directoryStamps
    let filtered = false
    const stale = () => this.need() !== scope
    const steps = graphSteps({
      roots: scope.roots.map((r) => ({ id: r.id, label: r.cfg.label })),
      files,
      read: (r, p) => this.loadFile(scope, r, p)?.buf.toString('utf8') ?? null,
      visible: (r, p) => {
        if (scope.allowed(r, p)) return true
        filtered = true
        return false
      },
    })
    const body = await inPieces(steps, stale)
    if (!body || stale()) return
    const stamp = sha256(Buffer.from(JSON.stringify(body))).slice(0, 16)
    const graph = { scope, body, stamp }
    if (files === this.files && gen === this.titleGen && (!filtered || stamps === this.directoryStamps))
      this.graphCache = { files, gen, graph, filtered }
    return graph
  }

  async tree(f: FrameOf<'memory.tree'>): Promise<Body<'memory.listing'>> {
    const scope = this.need()
    if (f.root_id === null) {
      const roots: MemoryRootInfoT[] = scope.roots.map((r) => ({
        id: r.id,
        label: r.cfg.label,
        files: this.files.get(r.id)?.size ?? 0,
      }))
      return { roots, entries: [], next_cursor: null }
    }
    const m = this.files.get(f.root_id)
    if (!m || !scope.root(f.root_id)) this.notFound()
    const prefix = f.path === '' ? '' : `${f.path.replace(/\/+$/, '')}/`
    const dirs = new Map<string, MemoryEntryT>()
    const filesHere: MemoryEntryT[] = []
    for (const [p, info] of m) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const name = rest.slice(0, slash)
        if (!dirs.has(name)) dirs.set(name, { name, path: `${prefix}${name}`, type: 'dir' })
      } else
        filesHere.push({
          name: rest,
          path: p,
          type: 'file',
          size: info.size,
          mtime: isoOf(info.mtimeMs),
          ...(info.title ? { title: info.title.slice(0, 200) } : {}),
          previewable: true,
        })
    }
    if (prefix !== '' && dirs.size === 0 && filesHere.length === 0) this.notFound()
    const cmp = (a: MemoryEntryT, b: MemoryEntryT) =>
      a.name.toLowerCase() < b.name.toLowerCase()
        ? -1
        : a.name.toLowerCase() > b.name.toLowerCase()
          ? 1
          : a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0
    const all = [...[...dirs.values()].sort(cmp), ...filesHere.sort(cmp)]
    // the cursor is a position in this order: `i<n>` (opaque to the app)
    const start = f.cursor ? Math.max(0, Number(/^i(\d+)$/.exec(f.cursor)?.[1] ?? 0)) : 0
    const head = {
      root_id: f.root_id,
      path: f.path,
      entries: [] as MemoryEntryT[],
      next_cursor: 'i99999999' as string | null,
    }
    let used = jsonBytes({ ...ENVELOPE, type: 'memory.listing', ...head })
    const out: MemoryEntryT[] = []
    let i = start
    for (; i < all.length && out.length < LIST_PAGE_MAX; i++) {
      const e = all[i] as MemoryEntryT
      // the walk can be a couple of seconds old: what a page shows is checked again right now
      if (e.type === 'file' ? !scope.allowed(f.root_id, e.path) : !scope.dirVisible(f.root_id, e.path)) continue
      const add = jsonBytes(e) + 1
      if (used + add > FRAME_BUDGET && out.length > 0) break
      used += add
      out.push(e)
    }
    if (prefix !== '' && start === 0 && out.length === 0 && i >= all.length) this.notFound()
    return { root_id: f.root_id, path: f.path, entries: out, next_cursor: i < all.length ? `i${i}` : null }
  }

  /**
   * The text of a visible file and its hash, read from the file that was opened and verified (never by name again), at
   * most `max_file_kb` of it. The last file is kept so chunks 2..n do not re-read it; the open and the checks still run
   * for every call. Null = not in scope, or not text (a NUL byte, invalid UTF-8).
   */
  private loadFile(
    scope: MemoryScope,
    rootId: string,
    rel: string,
    cap = (this.cfg?.max_file_kb ?? 512) * 1024,
  ): { buf: Buffer; sha: string; abs: string; mode: number; mtimeMs: number; fullSize: number } | null {
    const o = scope.open(rootId, rel)
    if (!o) return null
    try {
      const key = `${o.dev}\0${o.ino}\0${o.size}\0${o.mtimeMs}\0${cap}`
      if (this.cache?.key === key) return { ...this.cache, abs: o.abs, mode: o.mode, mtimeMs: o.mtimeMs }
      const raw = readCapped(o, cap)
      const buf = asText(raw, o.size > cap)
      if (!buf) return null
      this.cache = { key, buf, sha: o.size > cap ? wholeFileSha(o) : sha256(buf), fullSize: o.size }
      return { ...this.cache, abs: o.abs, mode: o.mode, mtimeMs: o.mtimeMs }
    } catch {
      return null
    } finally {
      o.close()
    }
  }

  /** A partial preview never grants permission to replace the unseen end of a note. */
  editPath(rootId: string, path: string, size: number): string {
    const opened = this.need().open(rootId, path)
    if (!opened) return this.notFound()
    try {
      const cap = (this.cfg?.max_file_kb ?? 512) * 1024
      if (opened.size > cap || size > cap) throw new ReadError('too_large', 'This note is too long to edit here.')
      this.cache = null
      return opened.abs
    } finally {
      opened.close()
    }
  }

  async read(f: FrameOf<'memory.read'>): Promise<Body<'memory.file'>> {
    const scope = this.need()
    const hit = this.loadFile(scope, f.root_id, f.path)
    if (!hit) return this.notFound()
    const { buf, sha } = hit
    let start = Math.min(f.offset, buf.length)
    while (start < buf.length && ((buf[start] as number) & 0xc0) === 0x80) start++ // never start inside a character
    const head = {
      root_id: f.root_id,
      path: f.path,
      ...(editableDocument(f.path) && (hit.mode & 0o111 || !(hit.mode & 0o200) || !editableDocument(hit.abs))
        ? { read_only: true }
        : {}),
      mime: mimeOf(f.path),
      text: '',
      offset: start,
      next_offset: 4294967295 as number | null,
      size: hit.fullSize, // the file's size; the text stops at max_file_kb, and the app says so
      mtime: isoOf(hit.mtimeMs),
      sha256: sha,
    }
    const base = () => jsonBytes({ ...ENVELOPE, type: 'memory.file', ...head })
    // links ride on the first chunk only, are capped at MEMORY_LINKS_MAX_BYTES encoded, and are dropped first when room runs short
    let links: MemoryLinkT[] | undefined
    if (start === 0) {
      const text = buf.toString('utf8')
      const resolved = resolveLinks(
        extractLinks(text),
        { rootId: f.root_id, path: f.path },
        {
          has: (r, p) => this.files.get(r)?.has(p) ?? false,
          paths: (r) => this.files.get(r)?.keys() ?? [],
          rootIds: () => [...this.files.keys()],
        },
        (r, p) => scope.allowed(r, p),
      )
      links = capLinks(resolved, MEMORY_LINKS_MAX_BYTES)
    }
    let room = FRAME_BUDGET - (base() + (links?.length ? jsonBytes({ links }) - 1 : 0)) - 2
    if (links?.length && room < 4096) {
      links = undefined
      room = FRAME_BUDGET - base() - 2
    }
    const remaining = buf.length - start
    let end = start
    if (remaining > 0) {
      // largest code-point-aligned cut whose JSON-encoded text fits `room`
      const fits = (cut: number) =>
        Buffer.byteLength(JSON.stringify(buf.subarray(start, cut).toString('utf8')), 'utf8') - 2 <= room
      let lo = start
      let hi = Math.min(buf.length, start + Math.max(0, room))
      const align = (c: number) => {
        while (c > start && c < buf.length && ((buf[c] as number) & 0xc0) === 0x80) c--
        return c
      }
      hi = align(hi)
      if (fits(hi)) lo = hi
      else {
        let a = start
        let b = hi
        while (a < b) {
          const mid = align(Math.ceil((a + b) / 2))
          if (mid <= a) break
          if (fits(mid)) a = mid
          else b = mid - 1
        }
        lo = align(a)
      }
      end = lo
      if (end === start) throw new ReadError('too_large', 'That note is too large to send.')
    }
    return {
      ...head,
      text: buf.subarray(start, end).toString('utf8'),
      offset: start,
      next_offset: end < buf.length ? end : null,
      ...(links ? { links } : {}),
    }
  }

  async search(f: FrameOf<'memory.search'>): Promise<Body<'memory.results'>> {
    const scope = this.need()
    const db = this.db
    if (!db) throw new ReadError('memory_off', 'The memory browser is off.')
    const q = buildFtsQuery(f.q)
    const state =
      this.indexing || this.scan.running || this.index.running ? 'indexing' : this.indexError ? 'dirty' : 'ready'
    if (!q.match) return { hits: [], next_cursor: null, index: state }
    const roots = f.root_ids.filter((r) => scope.root(r))
    if (f.root_ids.length > 0 && roots.length === 0) return { hits: [], next_cursor: null, index: state }
    const start = f.cursor ? Math.max(0, Number(/^i(\d+)$/.exec(f.cursor)?.[1] ?? 0)) : 0
    const t0 = this.o.clock.now()
    let rows: Array<{ root: string; path: string; mtime_ms: number; title: string; snip: string }>
    try {
      const where = roots.length ? `AND f.root IN (${roots.map(() => '?').join(',')})` : ''
      rows = db
        .query(
          `SELECT f.root AS root, f.path AS path, f.mtime_ms AS mtime_ms, f.title AS title,
                  snippet(mem_fts, -1, char(1), char(2), '…', 24) AS snip
             FROM mem_fts JOIN idx_files f ON f.id = mem_fts.rowid
            WHERE mem_fts MATCH ? ${where} ORDER BY rank LIMIT ? OFFSET ?`,
        )
        .all(q.match, ...roots, f.limit + 1, start) as typeof rows
    } catch (e) {
      this.o.log.warn('memory search failed', { error: (e as Error).message })
      throw new ReadError('bad_query', 'That search is not valid.')
    }
    void t0
    const hits: MemoryHitT[] = []
    let used = 0
    let consumed = 0
    for (const r of rows.slice(0, f.limit)) {
      consumed++
      // visible right now? (an exclude or a private marker added since the index was built)
      if (!isOwnNote(r.path) || !scope.allowed(r.root, r.path)) continue
      const { text, marks } = fromMarked(r.snip)
      const hit: MemoryHitT = {
        root_id: r.root,
        path: r.path,
        title: r.title.slice(0, 200),
        snippet: text,
        marks,
        mtime: isoOf(r.mtime_ms),
      }
      used += jsonBytes(hit) + 1
      if (used > FRAME_BUDGET) {
        consumed--
        break
      }
      hits.push(hit)
    }
    return { hits, next_cursor: rows.length > consumed ? `i${start + consumed}` : null, index: state }
  }

  // ---- [Ask {agent}] -----------------------------------------------------------------------------------------------

  checkRefs(refs: MessageRefT[]): { meta: Record<string, string>; notes: string[] } {
    const meta: Record<string, string> = {}
    const notes: string[] = []
    const scope = this.scope
    let first = true
    for (const ref of refs) {
      const hit = scope && this.enabled() ? this.loadFile(scope, ref.root_id, ref.path) : null
      if (!hit) {
        notes.push("That note isn't shared anymore.")
        continue
      }
      const changed = hit.sha !== ref.sha256
      if (first) {
        meta.memory_root = ref.root_id
        meta.memory_path = hit.abs
        first = false
      } else notes.push(`(Also attached: ${hit.abs})`)
      if (changed) meta.memory_changed = 'true'
    }
    return { meta, notes }
  }
}

/** FTS5 snippet with \x01 and \x02 around matches -> plain text and `[start, end)` UTF-16 offsets. */
function fromMarked(s: string): { text: string; marks: [number, number][] } {
  let text = ''
  const marks: [number, number][] = []
  let open = -1
  for (const ch of s) {
    if (ch === '\x01') open = text.length
    else if (ch === '\x02') {
      if (open >= 0 && text.length <= SNIPPET_MAX) marks.push([open, Math.min(text.length, SNIPPET_MAX)])
      open = -1
    } else if (text.length < SNIPPET_MAX) text += ch
  }
  return { text, marks: marks.filter(([a, b]) => a < b && a < SNIPPET_MAX).slice(0, 20) }
}
