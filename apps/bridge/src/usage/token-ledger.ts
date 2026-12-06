// The token ledger: what each Claude Code message and each live SDK turn cost, counted once. Keyed by `messageId:requestId`, with copies of one
// key merged by the larger value per channel (a message repeats once per content block, and a resumed or forked transcript copies it
// again). A turn the SDK runner saw end live is one `live` entry; the transcript lines of that session inside the turn's time window are the
// same turn seen a second time, so the pair counts as the larger of the two per channel, never their sum. A turn of a pane (cli) comes only
// from the transcript. Kept in `<home>/token-ledger.json` (0600, written atomically) with each transcript's resume position in the same
// file, so a restart neither forgets the totals nor rereads whole transcripts. A file that cannot be read is moved aside (never
// written over) and the ledger starts empty; `status()` says so.
import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../fsutil.ts'
import { mainSessionHome } from '../main-wake.ts'
import { type Channels, readTranscriptRecords, type TranscriptPosition, type UsageRecord } from './transcript-reader.ts'

export const LEDGER_FILE = 'token-ledger.json'
export const LEDGER_RETENTION_MS = 35 * 86_400_000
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
export const channelTotal = (c: Channels): number => c.input + c.cacheNew + c.cacheRead + c.output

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
type Persisted = {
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
  private readonly file: string
  private readonly now: () => number
  private st: Persisted = { v: 1, records: {}, live: [], files: {}, turns: {} }
  private unreadable = false
  private readonly chains = new Map<string, Promise<unknown>>()

  constructor(private readonly o: LedgerOptions) {
    this.file = join(o.home, LEDGER_FILE)
    this.now = o.now ?? Date.now
    this.load()
  }

  private load(): void {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.setAside('unreadable')
      return
    }
    try {
      const raw = JSON.parse(text) as Partial<Persisted>
      if (raw?.v !== 1 || typeof raw.records !== 'object' || !Array.isArray(raw.live) || typeof raw.files !== 'object')
        throw new Error('shape')
      this.st = { v: 1, records: raw.records ?? {}, live: raw.live, files: raw.files ?? {}, turns: raw.turns ?? {} }
    } catch {
      this.setAside('torn')
    }
  }

  private setAside(why: string): void {
    this.unreadable = true
    try {
      renameSync(this.file, `${this.file}.bad`)
    } catch {
      // nothing to move: the file is not there to be written over
    }
    this.o.audit?.('token_ledger_set_aside', { why })
  }

  /** Whether the file on disk had to be set aside when the ledger was opened (the totals then start from the transcripts again). */
  status(): { setAside: boolean } {
    return { setAside: this.unreadable }
  }

  private save(): void {
    const cutoff = this.now() - LEDGER_RETENTION_MS
    const keys = Object.keys(this.st.records)
    for (const k of keys) if ((this.st.records[k] as StoredRecord).t < cutoff) delete this.st.records[k]
    const left = Object.keys(this.st.records)
    if (left.length > LEDGER_MAX_RECORDS) {
      left.sort((a, b) => (this.st.records[a] as StoredRecord).t - (this.st.records[b] as StoredRecord).t)
      for (const k of left.slice(0, left.length - LEDGER_MAX_RECORDS)) delete this.st.records[k]
    }
    this.st.live = this.st.live.filter((l) => l.endMs >= cutoff)
    try {
      writeFileAtomic(this.file, JSON.stringify(this.st), 0o600)
    } catch (e) {
      this.o.audit?.('token_ledger_unwritable', { error: (e as Error).message })
    }
  }

  private merge(thread: string, r: UsageRecord, sdkSessions: ReadonlySet<string>): void {
    if (r.key === null) return
    const runtime: Runtime =
      r.entrypoint !== null ? runtimeOfEntrypoint(r.entrypoint) : sdkSessions.has(r.sessionId) ? 'sdk' : 'cli'
    const held = this.st.records[r.key]
    this.st.records[r.key] = held
      ? { ...held, c: maxOf(held.c, r.tokens) }
      : { t: r.timestampMs, s: r.sessionId, r: runtime, c: r.tokens, th: thread }
  }

  /**
   * Reads each file from where the last scan stopped and merges what it finds. One backfill per thread at a time (a second call waits
   * for the first), so two overlapping scans never read one file twice at once. `files` is the thread's whole transcript list: a
   * file no longer listed is forgotten. Resolves with how many records were read and how many lines or files could not be.
   */
  backfill(
    thread: string,
    files: readonly string[],
    opts: { sdkSessions?: ReadonlySet<string> } = {},
  ): Promise<{ read: number; skippedLines: number; unreadableFiles: number }> {
    const run = async () => {
      const positions: Record<string, TranscriptPosition> = {}
      const before = this.st.files[thread] ?? {}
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
        for (const rec of r.records) this.merge(thread, rec, opts.sdkSessions ?? new Set())
        read += r.records.length
        skippedLines += r.skippedLines
        positions[path] = r.position
      }
      this.st.files[thread] = positions
      this.save()
      return { read, skippedLines, unreadableFiles }
    }
    const prev = this.chains.get(thread) ?? Promise.resolve()
    const next = prev.then(run, run)
    this.chains.set(thread, next)
    return next.finally(() => {
      if (this.chains.get(thread) === next) this.chains.delete(thread)
    })
  }

  /** The turn number the next live turn of this thread takes (1 for the first, kept across restarts). */
  nextTurn(thread: string): number {
    return (this.st.turns[thread] ?? 0) + 1
  }

  /** A turn counted live from an SDK result. The same `key` again changes nothing. Returns the turn number it holds. */
  recordLive(t: Omit<LiveTurn, 'turn'>): number {
    const held = this.st.live.find((l) => l.key === t.key)
    if (held) return held.turn
    const turn = this.nextTurn(t.thread)
    this.st.turns[t.thread] = turn
    this.st.live.push({ ...t, turn })
    this.save()
    return turn
  }

  /** Totals for the records and live turns in [sinceMs, untilMs), for one thread or all (a live turn counts at its end). */
  totals(o: { sinceMs?: number; untilMs?: number; thread?: string } = {}): LedgerTotals {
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
    const entries = Object.entries(this.st.records)
    const covered = new Set<string>()
    // SDK Main can run in a separate supervisor process. Its writer owns a separate file.
    const main =
      o.thread === undefined || o.thread === 'main'
        ? new TokenLedger({ ...this.o, home: mainSessionHome(this.o.home) }).st.live
        : []
    for (const l of [...this.st.live, ...main]) {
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
