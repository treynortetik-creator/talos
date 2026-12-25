// The token ledger: what each Claude Code message and each live SDK turn cost, counted once. Keyed by `messageId:requestId`, with copies of one
// key merged by the larger value per channel (a message repeats once per content block, and a resumed or forked transcript copies it
// again). A turn the SDK runner saw end live is one `live` entry; the transcript lines of that session inside the turn's time window are the
// same turn seen a second time, so the pair counts as the larger of the two per channel, never their sum. A turn of a pane (cli) comes only
// from the transcript.
//
// Kept in `<home>/token-ledger/<day>.jsonl` (0600), one file per day of writing: a line per new or changed record, live turn and transcript
// position, only ever appended, so no save rewrites what is there. Reading merges the days as a scan merges (the larger value, one entry
// per key), so a line that is there twice counts once. A day past the retention is deleted whole. A transcript's position is written after
// its records, so a crash in between reads that part again; a line it cut off is skipped. A file that cannot be read is moved aside (never
// written over) and the transcripts are read again from the start: a `reset` line voids every position before it, so a restart in between
// does the same. When a write fails, the lines wait in memory and go first next time.
//
// Opening reads in steps, beside everything else the process does; whoever counts or asks waits for it.
//
// Before, everything was in one `<home>/token-ledger.json`. It is read as the oldest day and never written: an older Talos put back finds it
// as it was and catches up from the transcripts. It goes when it has not been written for the retention.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { ensureDir, mtimeMs } from '../fsutil.ts'
import { mainSessionHome } from '../main-wake.ts'
import { type Channels, readTranscriptRecords, type TranscriptPosition, type UsageRecord } from './transcript-reader.ts'

export const LEDGER_FILE = 'token-ledger.json'
const LEDGER_DAYS = 'token-ledger'
const DAY_FILE = /^\d{4}-\d\d-\d\d\.jsonl$/
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
/** How many records are handled before the process gets to do something else. */
const STEP = 1000
const READ_BYTES = 128 * 1024
/** How many waiting writes are made up for at once, after failed ones. */
const FLUSH_AT_ONCE = 4
export const LEDGER_RETENTION_MS = 35 * DAY_MS
/** Past this many the oldest hours go. */
export const LEDGER_MAX_RECORDS = 200_000
export type Runtime = 'sdk' | 'cli' | 'headless'

const ZERO: Channels = { input: 0, cacheNew: 0, cacheRead: 0, output: 0 }
const maxOf = (a: Channels, b: Channels): Channels => ({
  input: Math.max(a.input, b.input),
  cacheNew: Math.max(a.cacheNew, b.cacheNew),
  cacheRead: Math.max(a.cacheRead, b.cacheRead),
  output: Math.max(a.output, b.output),
})
const plus = (a: Channels, b: Channels): Channels => ({
  input: a.input + b.input,
  cacheNew: a.cacheNew + b.cacheNew,
  cacheRead: a.cacheRead + b.cacheRead,
  output: a.output + b.output,
})
const sameChannels = (a: Channels, b: Channels): boolean =>
  a.input === b.input && a.cacheNew === b.cacheNew && a.cacheRead === b.cacheRead && a.output === b.output
const samePosition = (a: TranscriptPosition | undefined, b: TranscriptPosition): boolean =>
  a !== undefined &&
  a.resumeOffset === b.resumeOffset &&
  a.guardLength === b.guardLength &&
  a.guardHash === b.guardHash &&
  a.state?.entrypoint === b.state.entrypoint
export const channelTotal = (c: Channels): number => c.input + c.cacheNew + c.cacheRead + c.output

/** The ledger's day files of this home, oldest first. Throws when the folder is not there or can't be read. */
export function ledgerDays(home: string): string[] {
  const dir = join(home, LEDGER_DAYS)
  if (!lstatSync(dir).isDirectory()) throw new Error('not a folder')
  return readdirSync(dir)
    .filter((name) => DAY_FILE.test(name))
    .sort()
    .map((name) => join(dir, name))
}

/** Adds to a day file: never through a link, and never to something that is not a file. */
function appendTo(dir: string, name: string, text: string): void {
  ensureDir(dir)
  if (!lstatSync(dir).isDirectory()) throw new Error('not a folder')
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants
  const fd = openSync(join(dir, name), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a file')
    const bytes = Buffer.from(text)
    for (let done = 0; done < bytes.length; ) {
      const n = writeSync(fd, bytes, done)
      if (!(n > 0)) throw new Error('short write')
      done += n
    }
  } finally {
    closeSync(fd)
  }
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve))
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code

/** The runtime one `entrypoint` value names, as scripts/spend.py reads it: sdk, sdk-ts, sdk-py: the Agent SDK; sdk-cli: claude -p; else a terminal. */
export function runtimeOfEntrypoint(ep: string): Runtime {
  if (ep === 'sdk-cli') return 'headless'
  return ep === 'sdk' || ep.startsWith('sdk-ts') || ep.startsWith('sdk-py') ? 'sdk' : 'cli'
}

type StoredRecord = {
  /** timestamp ms, session id, runtime, channels */
  t: number
  s: string
  r: Runtime
  c: Channels
  th: string
}
export type LiveTurn = {
  key: string
  thread: string
  turn: number
  sessionId: string
  startMs: number
  endMs: number
  tokens: Channels
  costUsd?: number
}
/** One line of a day file: one of these. A kind this version doesn't know is passed over. */
type Line = {
  rec?: [key: string, record: StoredRecord]
  live?: LiveTurn
  pos?: [thread: string, path: string, position: TranscriptPosition]
  /** The last turn number of each thread: the first line of a day, so it outlives the days before. */
  turns?: Record<string, number>
  /** Every position before this line is void: the records it stood for may be gone. */
  reset?: true
}
/** The one file of an older Talos. */
type Whole = {
  v: 1
  records: Record<string, StoredRecord>
  live: LiveTurn[]
  files: Record<string, Record<string, TranscriptPosition>>
  turns: Record<string, number>
}

export type RuntimeTotals = { turns: number } & Channels
export type LedgerTotals = {
  byRuntime: Record<Runtime, RuntimeTotals>
  total: RuntimeTotals
}

export type LedgerOptions = {
  home: string
  now?: () => number
  /** Called when a write fails or a file is set aside: a fixed code and a short text, never token counts. */
  audit?: (event: string, fields?: Record<string, string>) => void
}

export class TokenLedger {
  private readonly now: () => number
  private readonly records = new Map<string, StoredRecord>()
  private readonly live = new Map<string, LiveTurn>()
  private files: Record<string, Record<string, TranscriptPosition>> = {}
  private readonly turns: Record<string, number> = {}
  /** Nothing before this time is kept. */
  private floor = Number.NEGATIVE_INFINITY
  /** The day file this process last wrote to. */
  private day = ''
  /** Lines a failed write left, oldest first. */
  private readonly unsaved: string[] = []
  private flushing = false
  /** What could not be read when the ledger was opened. */
  private readonly bad: string[] = []
  /** The one file of before is parsed: the only step of opening that can take long. Never rejects. */
  readonly oldFileRead: Promise<void>
  /** Everything on disk is taken in. Never rejects. */
  private readonly loaded: Promise<void>
  private readonly chains = new Map<string, Promise<unknown>>()

  constructor(private readonly o: LedgerOptions) {
    this.now = o.now ?? Date.now
    const old = this.readOld()
    this.oldFileRead = old.then(() => undefined)
    this.loaded = this.load(old).catch((e) =>
      this.o.audit?.('token_ledger_load_failed', { error: String((e as Error)?.message ?? e) }),
    )
  }

  private async load(old: Promise<Partial<Whole> | null>): Promise<void> {
    const raw = await old
    const records = raw?.records ?? {}
    let n = 0
    for (const key of Object.keys(records)) {
      const r = records[key]
      if (typeof r?.t === 'number') this.records.set(key, r)
      if (++n % STEP === 0) await pause()
    }
    for (const l of raw?.live ?? []) if (typeof l?.key === 'string') this.live.set(l.key, l)
    this.files = raw?.files ?? {}
    Object.assign(this.turns, raw?.turns)
    let days: string[] = []
    try {
      days = ledgerDays(this.o.home)
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') this.unreadable(join(this.o.home, LEDGER_DAYS), 'unreadable')
    }
    let skipped = 0
    for (const file of days) {
      try {
        skipped += await this.readDay(file)
      } catch (e) {
        if (codeOf(e) !== 'ENOENT') this.unreadable(file, 'unreadable')
      }
    }
    if (skipped > 0) this.o.audit?.('token_ledger_lines_skipped', { lines: String(skipped) })
    await this.prune()
    if (this.bad.length > 0) this.startOver()
  }

  private async readOld(): Promise<Partial<Whole> | null> {
    const file = join(this.o.home, LEDGER_FILE)
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') this.unreadable(file, 'unreadable')
      return null
    }
    try {
      const raw = JSON.parse(text) as Partial<Whole>
      if (raw?.v !== 1 || typeof raw.records !== 'object' || !Array.isArray(raw.live) || typeof raw.files !== 'object')
        throw new Error('shape')
      return raw
    } catch {
      this.unreadable(file, 'torn')
      return null
    }
  }

  /** Takes in a day file piece by piece. Resolves with how many lines could not be read. */
  private async readDay(file: string): Promise<number> {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) throw new Error('not a file')
      const decoder = new StringDecoder('utf8')
      const buffer = Buffer.allocUnsafe(READ_BYTES)
      let rest = ''
      let skipped = 0
      for (let at = 0; ; ) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, at)
        at += bytesRead
        const lines = (rest + decoder.write(buffer.subarray(0, bytesRead))).split('\n')
        rest = bytesRead > 0 ? (lines.pop() ?? '') : ''
        for (const line of lines) if (line !== '' && !this.take(line)) skipped += 1
        if (bytesRead === 0) return skipped
        await pause()
      }
    } finally {
      await handle.close()
    }
  }

  /** Takes in one line of a day file; false when it can't be read. */
  private take(line: string): boolean {
    try {
      const l = JSON.parse(line) as Line
      if (l.reset) this.files = {}
      else if (l.rec) {
        const [key, r] = l.rec
        if (typeof r?.t !== 'number' || typeof r.c !== 'object' || r.c === null) return false
        const held = this.records.get(key)
        this.records.set(key, held ? { ...held, c: maxOf(held.c, r.c) } : r)
      } else if (l.live) {
        this.live.set(l.live.key, l.live)
        this.sawTurn(l.live.thread, l.live.turn)
      } else if (l.pos) {
        const [thread, path, position] = l.pos
        const held = this.files[thread] ?? {}
        held[path] = position
        this.files[thread] = held
      } else for (const [thread, turn] of Object.entries(l.turns ?? {})) this.sawTurn(thread, turn)
      return true
    } catch {
      return false
    }
  }

  private sawTurn(thread: string, turn: number): void {
    this.turns[thread] = Math.max(this.turns[thread] ?? 0, turn)
  }

  private unreadable(path: string, why: string): void {
    this.bad.push(path)
    this.o.audit?.('token_ledger_set_aside', { why })
  }

  /**
   * The records before a position may have been in what could not be read: every transcript is read again, and what is held counts once.
   * That is written down before a file is moved away. If it can't be, the file stays, and the next start finds it and starts over too.
   */
  private startOver(): void {
    this.files = {}
    const dir = join(this.o.home, LEDGER_DAYS)
    const inTheWay = (path: string) => path === dir || path === join(dir, this.today())
    for (const path of this.bad.filter(inTheWay)) this.moveAside(path)
    this.append([{ reset: true }])
    if (this.unsaved.length === 0) for (const path of this.bad) if (!inTheWay(path)) this.moveAside(path)
  }

  private moveAside(path: string): void {
    let to = `${path}.bad`
    for (let n = 2; existsSync(to); n += 1) to = `${path}.bad${n}` // what was moved aside before stays
    try {
      renameSync(path, to)
    } catch {
      // nothing to move: the file is not there to be written over
    }
  }

  /** Whether a file on disk had to be set aside when the ledger was opened (the totals then start from the transcripts again). */
  async status(): Promise<{ setAside: boolean }> {
    await this.loaded
    return { setAside: this.bad.length > 0 }
  }

  private today(): string {
    return `${new Date(this.now()).toISOString().slice(0, 10)}.jsonl`
  }

  /** Adds lines to today's file. The first write of a day (and of a process) also clears away what is too old. */
  private append(lines: readonly Line[]): void {
    if (lines.length === 0) return
    const day = this.today()
    const first = day !== this.day
    this.day = day
    // a newline in front as well: the last write may have been cut off in the middle of a line
    const all = first ? [{ turns: this.turns }, ...lines] : lines
    this.unsaved.push(`\n${all.map((l) => JSON.stringify(l)).join('\n')}\n`)
    this.flush()
    if (first) void this.tidy()
  }

  /** Writes what waits, oldest first: a few writes now, the rest in later steps. After a failure it all waits for the next `append`. */
  private flush(): void {
    try {
      for (const text of this.unsaved.slice(0, FLUSH_AT_ONCE)) {
        appendTo(join(this.o.home, LEDGER_DAYS), this.today(), text)
        this.unsaved.shift()
      }
    } catch (e) {
      this.o.audit?.('token_ledger_unwritable', { error: (e as Error).message })
      return
    }
    if (this.unsaved.length === 0 || this.flushing) return
    this.flushing = true
    void pause().then(() => {
      this.flushing = false
      this.flush()
    })
  }

  /** Drops what is too old, in steps: past the retention, and over the most that is kept the oldest whole hours. */
  private async prune(): Promise<void> {
    const hours = new Map<number, number>()
    let n = 0
    for (const r of this.records.values()) {
      const hour = Math.floor(r.t / HOUR_MS)
      hours.set(hour, (hours.get(hour) ?? 0) + 1)
      if (++n % STEP === 0) await pause()
    }
    let floor = this.now() - LEDGER_RETENTION_MS
    let kept = 0
    for (const [hour, count] of [...hours].sort((a, b) => b[0] - a[0])) {
      if (kept >= LEDGER_MAX_RECORDS) {
        floor = Math.max(floor, (hour + 1) * HOUR_MS)
        break
      }
      kept += count
    }
    this.floor = floor
    for (const [key, r] of this.records) {
      if (r.t < floor) this.records.delete(key)
      if (++n % STEP === 0) await pause()
    }
    for (const [key, l] of this.live) if (l.endMs < floor) this.live.delete(key)
  }

  private async tidy(): Promise<void> {
    try {
      await this.prune()
      if (this.unsaved.length > 0) return // the turn numbers are not in today's file yet: the old days stay until the next start or day
      for (const file of ledgerDays(this.o.home))
        if (Date.parse(basename(file, '.jsonl')) + DAY_MS <= this.floor) rmSync(file, { force: true })
      const whole = join(this.o.home, LEDGER_FILE)
      if (mtimeMs(whole) < this.floor) rmSync(whole, { force: true })
    } catch (e) {
      this.o.audit?.('token_ledger_tidy_failed', { error: (e as Error).message })
    }
  }

  /** Takes in one record; false when it was held already and says nothing new. */
  private merge(thread: string, r: UsageRecord, sdkSessions: ReadonlySet<string>): boolean {
    if (r.key === null || r.timestampMs < this.floor) return false
    const runtime: Runtime =
      r.entrypoint !== null ? runtimeOfEntrypoint(r.entrypoint) : sdkSessions.has(r.sessionId) ? 'sdk' : 'cli'
    const held = this.records.get(r.key)
    const c = held ? maxOf(held.c, r.tokens) : r.tokens
    if (held && sameChannels(held.c, c)) return false
    this.records.set(r.key, held ? { ...held, c } : { t: r.timestampMs, s: r.sessionId, r: runtime, c, th: thread })
    return true
  }

  /**
   * Reads each file from where the last scan stopped and merges what it finds. One backfill per thread at a time (a second call waits
   * for the first), so two overlapping scans never read one file twice at once. `files` is the thread's whole transcript list: a
   * file no longer listed is forgotten. A scan that finds nothing new writes nothing. Resolves with how many records were read and how
   * many lines or files could not be.
   */
  backfill(
    thread: string,
    files: readonly string[],
    opts: { sdkSessions?: ReadonlySet<string> } = {},
  ): Promise<{ read: number; skippedLines: number; unreadableFiles: number }> {
    const run = async () => {
      await this.loaded
      const positions: Record<string, TranscriptPosition> = {}
      const before = this.files[thread] ?? {}
      let read = 0
      let skippedLines = 0
      let unreadableFiles = 0
      for (const path of files) {
        const r = await readTranscriptRecords(path, before[path])
        if (r === null) {
          unreadableFiles += 1
          const kept = before[path]
          if (kept) positions[path] = kept
          continue
        }
        for (let i = 0; i < r.records.length; i += STEP) {
          const keys = new Set<string>()
          for (const rec of r.records.slice(i, i + STEP))
            if (rec.key !== null && this.merge(thread, rec, opts.sdkSessions ?? new Set())) keys.add(rec.key)
          this.append([...keys].map((key): Line => ({ rec: [key, this.records.get(key) as StoredRecord] })))
          await pause()
        }
        if (!samePosition(before[path], r.position)) this.append([{ pos: [thread, path, r.position] }])
        read += r.records.length
        skippedLines += r.skippedLines
        positions[path] = r.position
      }
      this.files[thread] = positions
      return { read, skippedLines, unreadableFiles }
    }
    const prev = this.chains.get(thread) ?? Promise.resolve()
    const next = prev.then(run, run)
    this.chains.set(thread, next)
    return next.finally(() => {
      if (this.chains.get(thread) === next) this.chains.delete(thread)
    })
  }

  /**
   * A turn counted live from an SDK result. The same `key` again changes nothing; without one the turn number makes it. Resolves with the
   * turn number it holds (1 for a thread's first, kept across restarts).
   */
  async recordLive(t: Omit<LiveTurn, 'turn' | 'key'> & { key?: string }): Promise<number> {
    await this.loaded
    const turn = (this.turns[t.thread] ?? 0) + 1
    const key = t.key ?? `${t.thread}:${turn}`
    const held = this.live.get(key)
    if (held) return held.turn
    this.turns[t.thread] = turn
    this.live.set(key, { ...t, key, turn })
    this.append([{ live: { ...t, key, turn } }])
    return turn
  }

  /** Totals for the records and live turns in [sinceMs, untilMs), for one thread or all (a live turn counts at its end). */
  async totals(o: { sinceMs?: number; untilMs?: number; thread?: string } = {}): Promise<LedgerTotals> {
    await this.loaded
    const since = o.sinceMs ?? Number.NEGATIVE_INFINITY
    const until = o.untilMs ?? Number.POSITIVE_INFINITY
    const inWindow = (t: number) => t >= since && t < until
    const out: LedgerTotals = {
      byRuntime: { sdk: { turns: 0, ...ZERO }, cli: { turns: 0, ...ZERO }, headless: { turns: 0, ...ZERO } },
      total: { turns: 0, ...ZERO },
    }
    const add = (runtime: Runtime, c: Channels) => {
      out.byRuntime[runtime] = { ...plus(out.byRuntime[runtime], c), turns: out.byRuntime[runtime].turns + 1 }
      out.total = { ...plus(out.total, c), turns: out.total.turns + 1 }
    }
    const covered = new Set<string>()
    // SDK Main can run in a separate supervisor process. Its writer owns a separate file.
    const main =
      o.thread === undefined || o.thread === 'main'
        ? new TokenLedger({ ...this.o, home: mainSessionHome(this.o.home) })
        : null
    await main?.loaded
    const entries = [...this.records]
    for (const l of [...this.live.values(), ...(main?.live.values() ?? [])]) {
      if (o.thread !== undefined && l.thread !== o.thread) continue
      let seen: Channels = ZERO
      for (const [k, r] of entries) {
        if (r.s !== l.sessionId || r.t < l.startMs || r.t > l.endMs || covered.has(k)) continue
        covered.add(k)
        seen = plus(seen, r.c)
      }
      if (inWindow(l.endMs)) add('sdk', maxOf(l.tokens, seen))
    }
    for (const [k, r] of entries) {
      if (covered.has(k) || !inWindow(r.t) || (o.thread !== undefined && r.th !== o.thread)) continue
      add(r.r, r.c)
    }
    return out
  }
}
