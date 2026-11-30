// The supervisor's worker events (worker-lifecycle/event-log.ts, worker-events.jsonl in the Talos home) read by the bridge, a
// process apart from it. At each router tick: the lines after the last (generation, seq) this bridge handled, each handed on once,
// then the new cursor kept (in memory, and in kv for the next start).
//   - No cursor yet (the first start ever): begin at the end. Old history never becomes a notice.
//   - A new generation (the supervisor started again): its lines are read from its first seq.
//   - A roll to worker-events.jsonl.1: the reader follows each file by inode, so nothing between the two is lost.
//   - A torn last line (still being written): skipped, the cursor stays before it, the next tick reads it.
//   - A log that starts over below the cursor (the file was removed, so generations count from 1 again): every line in it is new.
//   - A line or a kept cursor whose generation is far ahead of the clock (WORKER_EVENTS_AHEAD_MS) was not the supervisor's: ignored.
//   - A `dropped` marker (the supervisor's reader fell behind): logged, no notice. The stop watch's poll is the backstop.
// It never throws and never stops the router's other watches: a store that fails (busy, a full disk) or a log that cannot be read is
// told once per change of trouble, and the in-memory cursor keeps a line from being handed on twice while kv cannot keep it.
import {
  type LoggedWorkerEvent,
  WORKER_EVENTS_AHEAD_MS,
  type WorkerEvent,
  WorkerEventsReader,
} from '../worker-lifecycle/index.ts'

export const WORKER_EVENTS_CURSOR_KEY = 'worker_events:cursor'

type Cursor = { generation: number; seq: number }
export type StoppedEvent = Exclude<WorkerEvent, { kind: 'dropped' }>

export type WorkerEventsFeedDeps = {
  /** The Talos home the supervisor writes worker-events.jsonl into. */
  home: string
  kvGet: (key: string) => string | undefined
  kvSet: (key: string, value: string) => void
  /** One call per `exited` or `turn_ended` line, in order. Never throws (a throw is logged and the rest go on). */
  onEvent: (evt: StoppedEvent) => void
  warn: (msg: string, f?: Record<string, unknown>) => void
  /** The wall clock in ms the supervisor's generations are judged by; Date.now when not given. */
  now?: () => number
}

const before = (a: Cursor, b: Cursor) => a.generation < b.generation || (a.generation === b.generation && a.seq < b.seq)

function parseCursor(raw: string | undefined): Cursor | undefined {
  if (raw === undefined) return undefined
  try {
    const c = JSON.parse(raw) as Partial<Cursor>
    if (Number.isInteger(c.generation) && Number.isInteger(c.seq)) return c as Cursor
  } catch {
    // unreadable: start again at the end, as on a first start
  }
  return undefined
}

type Trouble = 'cursor_read' | 'cursor_kept' | 'log_read'
const TROUBLE: Record<Trouble, string> = {
  cursor_read: 'worker events cursor not read',
  cursor_kept: 'worker events cursor not kept',
  log_read: 'worker events not read',
}

export class WorkerEventsFeed {
  private readonly reader: WorkerEventsReader
  /** The last line handled (undefined until kv was read); kv holds a copy for the next start. */
  private cursor: Cursor | undefined
  private loaded = false
  /** A cursor kv has not taken yet: kept again at the next tick. */
  private unsaved = false
  private trouble = new Map<Trouble, string>()

  constructor(private readonly d: WorkerEventsFeedDeps) {
    this.reader = new WorkerEventsReader(
      d.home,
      (msg, f) => this.warn(msg, f),
      () => this.now(),
    )
  }

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  tick(): void {
    try {
      this.step()
    } catch (err) {
      this.tell('log_read', err) // a bug of this feed's own: still never the router's
    }
  }

  private step(): void {
    if (!this.loaded) {
      let raw: string | undefined
      try {
        raw = this.d.kvGet(WORKER_EVENTS_CURSOR_KEY)
      } catch (err) {
        this.tell('cursor_read', err) // no cursor known: nothing read until kv answers, so nothing is missed or replayed
        return
      }
      this.ok('cursor_read')
      const kept = parseCursor(raw)
      // a cursor no supervisor line could have given (kept from a forged one) would hide every real event: start at the end again
      this.cursor = kept && kept.generation <= this.now() + WORKER_EVENTS_AHEAD_MS ? kept : undefined
      this.loaded = true
    }
    let all: LoggedWorkerEvent[]
    try {
      all = this.reader.read()
    } catch (err) {
      this.tell('log_read', err)
      this.keep()
      return
    }
    this.ok('log_read')
    let cursor = this.cursor
    if (!cursor) {
      this.moveTo(all.at(-1) ?? { generation: 0, seq: 0 })
      return
    }
    let events = all.filter((e) => before(cursor as Cursor, e))
    const last = all.at(-1)
    if (events.length === 0 && last && before(last, cursor) && !this.reader.skipped) {
      // the log started over below the cursor: what it holds came after the last line this bridge read. Not when a file was
      // skipped: what was read is then only part of the log, and the older part looks like a log that started over.
      cursor = { generation: 0, seq: 0 }
      events = all
    }
    let moved: Cursor | undefined
    for (const e of events) {
      moved = e
      const { generation: _g, seq: _s, ...evt } = e
      if (evt.kind === 'dropped') {
        this.warn('worker events dropped by the supervisor', { count: evt.count })
        continue
      }
      try {
        this.d.onEvent(evt)
      } catch (err) {
        this.warn('worker event not handled', { kind: evt.kind, error: (err as Error).message })
      }
    }
    if (moved) this.moveTo(moved)
    else this.keep()
  }

  private moveTo(c: Cursor): void {
    this.cursor = { generation: c.generation, seq: c.seq }
    this.unsaved = true
    this.keep()
  }

  /** The in-memory cursor into kv, if kv has not got it yet. */
  private keep(): void {
    if (!this.unsaved || !this.cursor) return
    try {
      this.d.kvSet(WORKER_EVENTS_CURSOR_KEY, JSON.stringify(this.cursor))
    } catch (err) {
      this.tell('cursor_kept', err)
      return
    }
    this.unsaved = false
    this.ok('cursor_kept')
  }

  /** Told once for each new error of a kind, not at every tick while it lasts. */
  private tell(kind: Trouble, err: unknown): void {
    const why = String((err as Error)?.message ?? err)
    if (this.trouble.get(kind) === why) return
    this.trouble.set(kind, why)
    this.warn(TROUBLE[kind], { error: why })
  }

  /** The log, guarded: a warn that throws never reaches the router. */
  private warn(msg: string, f?: Record<string, unknown>): void {
    try {
      this.d.warn(msg, f)
    } catch {
      // nowhere left to tell it
    }
  }

  private ok(kind: Trouble): void {
    this.trouble.delete(kind)
  }
}
