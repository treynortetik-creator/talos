// The lifecycle's events (interface.ts WorkerEvent) as a file in the Talos home, for a process that is not the supervisor: the bridge
// runs apart from it and shares only files (workers.json and the like). One JSON line per event in worker-events.jsonl,
// `{v:1, generation, seq, ...event}`: a generation is one supervisor run's (it grows across runs, never below the start time in
// ms), and seq rises within it. Past about a megabyte the file moves to worker-events.jsonl.1 (the one older file kept) and a new
// one starts. TypeScript only: nothing on the Mac side reads it, and workers.json is not touched.
//
// Writing never reaches back into the engine: the events are read from the lifecycle's own stream by a loop of its own, a line is
// one O_APPEND write, and a write that fails is told once (audit) and dropped.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  type Stats,
  writeSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { WorkerEvent, WorkerLifecycle } from './interface.ts'

export const WORKER_EVENTS_FILE = 'worker-events.jsonl'
/**
 * How far past the clock a line's generation may be. A generation is the wall clock in ms when a supervisor run started, or one above
 * the highest in the log (nextGeneration), so it is never really ahead of the clock; the day is room for a clock set back. A line
 * further ahead was not written by the supervisor and is ignored: it must not become a reader's cursor or the next run's floor.
 * A forged line inside the bound is not told apart; the guards and the OS sandbox keep sessions from writing the file.
 */
export const WORKER_EVENTS_AHEAD_MS = 24 * 60 * 60 * 1000
/** About how large the file may grow before it rolls. */
export const WORKER_EVENTS_ROLL_BYTES = 1_000_000

const Asked = z.enum(['owner', 'cap', 'idle', 'stop', 'update', 'restart'])
const Line = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('exited'),
    at: z.string(),
    thread: z.string(),
    sessionId: z.string().nullable(),
    pid: z.number().int(),
    code: z.number().int().nullable(),
    signal: z.number().int().nullable(),
    hostLost: z.boolean(),
    asked: Asked.nullable(),
    transcriptPath: z.string().nullable(),
  }),
  z.object({
    kind: z.literal('turn_ended'),
    at: z.string(),
    thread: z.string(),
    sessionId: z.string().nullable(),
    transcriptPath: z.string().nullable(),
  }),
  z.object({ kind: z.literal('dropped'), count: z.number().int().min(0) }),
])
const Logged = z
  .object({ v: z.literal(1), generation: z.number().int().min(0), seq: z.number().int().min(0) })
  .and(Line)

export type LoggedWorkerEvent = { generation: number; seq: number } & WorkerEvent

const pathOf = (home: string) => join(home, WORKER_EVENTS_FILE)

/** The valid lines of `text`, in order: only those ended by a newline (after the last one: nothing, or a line still being written). */
function parseLines(text: string): LoggedWorkerEvent[] {
  const out: LoggedWorkerEvent[] = []
  const lines = text.split('\n')
  lines.pop() // after the last newline: nothing, or a line still being written (torn)
  for (const l of lines) {
    if (!l) continue
    let raw: unknown
    try {
      raw = JSON.parse(l)
    } catch {
      continue
    }
    const r = Logged.safeParse(raw)
    if (!r.success) continue
    const { v: _v, ...rest } = r.data
    out.push(rest as LoggedWorkerEvent)
  }
  return out
}

/** Far past any file the writer leaves (it rolls at about WORKER_EVENTS_ROLL_BYTES): a larger one is not the log, and is not read. */
export const WORKER_EVENTS_READ_CAP = 2 * 1024 * 1024
/**
 * A file's first line (up to this many bytes) kept to tell it from a new file that got the same inode number (a removed log, a new one
 * made): every line starts alike, so only the whole line, with its time and thread, tells two files apart.
 */
const HEAD_MAX = 4096

type FileSeen = { head: Buffer; offset: number; events: LoggedWorkerEvent[] }
const after_ = (e: { generation: number; seq: number }, a: { generation: number; seq: number }) =>
  e.generation > a.generation || (e.generation === a.generation && e.seq > a.seq)

/**
 * A reader of the log that keeps what it read: for each file (by device and inode) the byte offset after its last whole line and the
 * lines before it, so a later read takes only the bytes appended since. A file is read whole on the first look, after a roll brings a
 * new one, or when its first line is no longer the one it started with (rewritten, or a new file on a reused inode number).
 *   - Never through a link, never a file that is not a regular one or is past WORKER_EVENTS_READ_CAP: `warn` is told (once, until
 *     that file reads again) and the file is skipped.
 *   - A roll between the opens of the two files loses nothing: .1 is opened, then the current file, then .1 is looked at again; if it
 *     is not the file opened, the roll moved the old current file there and it is opened and read too. Lines are kept once each,
 *     sorted by (generation, seq).
 */
export class WorkerEventsReader {
  private files = new Map<string, FileSeen>()
  private said = new Map<string, string>()
  private skippedNow = false

  constructor(
    private readonly home: string,
    private readonly warn?: (msg: string, f?: Record<string, unknown>) => void,
    /** The wall clock in ms (WORKER_EVENTS_AHEAD_MS is measured from it). */
    private readonly now: () => number = Date.now,
  ) {}

  private saidAhead = false

  /** Was `e` written by a supervisor, going by its generation? The first one ignored is told. */
  private plausible(e: LoggedWorkerEvent): boolean {
    if (e.generation <= this.now() + WORKER_EVENTS_AHEAD_MS) return true
    if (!this.saidAhead) this.warn?.('worker events line ignored', { why: 'its generation is far ahead of the clock' })
    this.saidAhead = true
    return false
  }

  /** Every line in the log now (the older file and the current one), oldest first; after `after` when given. */
  read(after?: { generation: number; seq: number }): LoggedWorkerEvent[] {
    const main = pathOf(this.home)
    const old = `${main}.1`
    const kept: LoggedWorkerEvent[][] = []
    const keys = new Set<string>()
    this.skippedNow = false
    const oldIno = inoAt(old)
    this.take(old, kept, keys)
    this.take(main, kept, keys)
    if (inoAt(old) !== oldIno) this.take(old, kept, keys) // a roll between the two opens: the file read as current a moment ago is now .1
    for (const k of [...this.files.keys()]) if (!keys.has(k)) this.files.delete(k) // gone with a roll
    const seen = new Set<string>()
    const all: LoggedWorkerEvent[] = []
    for (const list of kept)
      for (const e of list) {
        const id = `${e.generation}:${e.seq}`
        if (seen.has(id)) continue
        seen.add(id)
        if (!after || after_(e, after)) all.push(e)
      }
    return all.sort((a, b) => a.generation - b.generation || a.seq - b.seq)
  }

  /** Was a file there but not read (a link, not a regular file, too large, unreadable) at the last read? Its lines are not in it. */
  get skipped(): boolean {
    return this.skippedNow
  }

  /** One file: opened without following a link and without waiting on a pipe, checked, and read from where the last read ended. */
  private take(path: string, kept: LoggedWorkerEvent[][], keys: Set<string>): void {
    let fd: number
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') this.said.delete(path)
      else this.skip(path, code === 'ELOOP' ? 'a link' : `not opened (${code ?? 'error'})`)
      return
    }
    try {
      const st = fstatSync(fd)
      if (!st.isFile()) {
        this.skip(path, 'not a regular file')
        return
      }
      if (st.size > WORKER_EVENTS_READ_CAP) {
        this.skip(path, `larger than ${WORKER_EVENTS_READ_CAP} bytes`)
        return
      }
      // Every file opened in this read is kept, even one whose device and inode an earlier open in the same read had: a roll can
      // remove the old .1 and make the new current file on that same inode number (ext4 reuses one at once). tail() tells the two
      // apart by the first line, and lines met twice are dropped by (generation, seq) below.
      const key = `${st.dev}:${st.ino}`
      keys.add(key)
      kept.push(this.tail(fd, key, st).events)
      this.said.delete(path)
    } catch (err) {
      this.skip(path, `not read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`)
    } finally {
      closeSync(fd)
    }
  }

  private tail(fd: number, key: string, st: Stats): FileSeen {
    let f = this.files.get(key)
    if (f && (st.size < f.offset || !bytesAt(fd, 0, f.head.length).equals(f.head))) f = undefined // rewritten, or another file
    if (!f) f = { head: Buffer.alloc(0), offset: 0, events: [] }
    if (st.size > f.offset) {
      const buf = bytesAt(fd, f.offset, st.size - f.offset)
      const end = buf.lastIndexOf(0x0a)
      if (end >= 0) {
        for (const e of parseLines(buf.subarray(0, end + 1).toString('utf8'))) if (this.plausible(e)) f.events.push(e)
        f.offset += end + 1
      }
      if (f.head.length === 0 && f.offset > 0) {
        const first = bytesAt(fd, 0, Math.min(HEAD_MAX, f.offset))
        const nl = first.indexOf(0x0a)
        f.head = nl >= 0 ? first.subarray(0, nl + 1) : first
      }
    }
    this.files.set(key, f)
    return f
  }

  private skip(path: string, why: string): void {
    this.skippedNow = true
    if (this.said.get(path) === why) return
    this.said.set(path, why)
    this.warn?.('worker events file skipped', { file: basename(path), why })
  }
}

/** The inode at `path` itself (a link is not followed), or undefined when nothing is there. */
function inoAt(path: string): number | undefined {
  try {
    return lstatSync(path).ino
  } catch {
    return undefined
  }
}

/** `length` bytes from `position` (fewer if the file is shorter). */
function bytesAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length)
  let got = 0
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, position + got)
    if (n === 0) break
    got += n
  }
  return buf.subarray(0, got)
}

/**
 * The events in the log, oldest first (the older file, then the current one), after `after` when given: of a later generation, or
 * of the same one with a higher seq. A reader that restarts passes the last (generation, seq) it handled and gets what it missed.
 * One read from nothing kept: a reader that reads again and again keeps a WorkerEventsReader instead.
 */
export function readWorkerEvents(home: string, after?: { generation: number; seq: number }): LoggedWorkerEvent[] {
  return new WorkerEventsReader(home).read(after)
}

/**
 * This run's generation: above every generation in the log that can be read (with the reader's rule: never through a link, only a
 * regular file within WORKER_EVENTS_READ_CAP), and never below the wall clock in ms. A log that is skipped, unreadable or removed
 * cannot take it back below what an earlier run wrote or a reader holds as its cursor, as long as the clock does not go back: ms, not
 * seconds, so two runs a moment apart that cannot read each other's lines still differ.
 */
function nextGeneration(home: string, nowMs: number): number {
  const floor = Math.floor(nowMs)
  let top = 0
  try {
    for (const e of new WorkerEventsReader(home, undefined, () => nowMs).read()) top = Math.max(top, e.generation)
  } catch {
    // an unreadable log: the time alone
  }
  return Math.max(top + 1, floor)
}

/**
 * Appends one line: rolled first when the file is full, one write, mode 0600, never through a link. A file that does not end in a
 * newline (a write cut off by a crash or a full disk) gets one in the same write, so the torn text does not swallow this line.
 * Throws on failure.
 */
function appendLine(home: string, line: string, rollBytes: number): void {
  const path = pathOf(home)
  const open = () =>
    openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  let fd = open()
  try {
    if (fstatSync(fd).size + Buffer.byteLength(line) > rollBytes && fstatSync(fd).size > 0) {
      closeSync(fd)
      fd = -1
      renameSync(path, `${path}.1`) // the one older file kept: the last roll's goes
      fd = open()
    }
    const { size } = fstatSync(fd)
    const torn = size > 0 && bytesAt(fd, size - 1, 1)[0] !== 0x0a
    writeSync(fd, torn ? `\n${line}` : line)
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

/**
 * Appends every event of `lifecycle` to the log until the lifecycle's stream ends (detach). Resolves then. `audit` is told of a
 * write that failed, once for each distinct error: the event is dropped and the stream goes on.
 */
export async function logWorkerEvents(
  lifecycle: Pick<WorkerLifecycle, 'events'>,
  o: {
    home: string
    audit: (event: string, fields?: Record<string, string>) => void
    rollBytes?: number
    /** The wall clock in ms (the generation's floor); Date.now when not given. */
    now?: () => number
  },
): Promise<void> {
  const rollBytes = o.rollBytes ?? WORKER_EVENTS_ROLL_BYTES
  const generation = nextGeneration(o.home, (o.now ?? Date.now)())
  let seq = 0
  let said = ''
  for await (const e of lifecycle.events()) {
    seq++
    try {
      appendLine(o.home, `${JSON.stringify({ v: 1, generation, seq, ...e })}\n`, rollBytes)
      said = ''
    } catch (err) {
      const why = String((err as Error)?.message ?? err)
      if (why !== said) o.audit('worker_events_write_failed', { error: why })
      said = why
    }
  }
}
