// createWorkerLifecycle: the thread-session lifecycle as three operations (interface.ts). It owns the clock (a one-second heartbeat,
// one pass at a time, so a slow pane read never holds up another pass or the host's own timer), the order of what happens, and the
// answer to each intent. Behind it is the manager (workers.ts); nothing outside this folder reaches it.
import type { WorkerPort } from '@talos-app/protocol'
import { intend } from './intents.ts'
import type { Receipt, WorkerEvent, WorkerIntent, WorkerLifecycle, WorkerSnapshot } from './interface.ts'
import { depsOf } from './port.ts'
import { register } from './registry.ts'
import { WorkerManager } from './workers.ts'
import { setWorkersOn } from './workers-file.ts'

/** What the lifecycle takes of a clock: the wall time and a timer (the testkit's Clock has both). */
export type LifecycleClock = {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const TICK_MS = 1000
/** How many receipts are kept to answer a retry. */
const RECEIPTS_KEPT = 256
let generations = 0

/** How many events are kept for a reader that is behind. */
const EVENTS_KEPT = 200

export function createWorkerLifecycle(
  port: WorkerPort,
  clock: LifecycleClock,
  opts: { eventBuffer?: number } = {},
): WorkerLifecycle {
  const keep = opts.eventBuffer ?? EVENTS_KEPT
  const generation = ++generations
  if (port.config.workersOn) setWorkersOn(port.config.workersOn)
  let seq = 0
  let latest: WorkerSnapshot | null = null
  let detached = false // no more passes, no more intents (the host let go)
  let paused = false // the host's last answer was that it may not run: no passes and no intents until it says it may
  let detaching: Promise<void> | null = null
  let wake: (() => void) | null = null
  const changed = () => {
    const w = wake
    wake = null
    w?.()
  }

  // the events: one log, the newest `keep` held; `base` counts those that fell off the front, a reader's cursor counts from the start
  const log: WorkerEvent[] = []
  let base = 0
  let eventWake: (() => void) | null = null
  const tell = (e: Exclude<WorkerEvent, { kind: 'dropped' }>) => {
    log.push(e)
    while (log.length > keep) {
      log.shift()
      base++
    }
    const w = eventWake
    eventWake = null
    w?.()
  }

  const engine = new WorkerManager(
    // `file` is what buildWorkersFile returned: WorkersFile.parse made it, so every object in it is the snapshot's own (not the
    // engine's), and a host that changes a snapshot changes nothing (lifecycle.test.ts holds that)
    depsOf(port, clock, {
      event: tell,
      publish: (file, ownedPgids) => {
        const needsYou = Object.entries(file.threads).flatMap(([thread, e]) =>
          e.needs_you ? [{ thread, kind: e.needs_you.kind }] : [],
        )
        latest = { generation, seq: ++seq, at: new Date(clock.now()).toISOString(), file, needsYou, ownedPgids }
        changed()
      },
    }),
  )

  // ---- the heartbeat ---------------------------------------------------------------------------------------------------------
  let timer: unknown = null
  let pass: Promise<void> = Promise.resolve()
  const arm = () => {
    if (detached) return
    timer = clock.setTimeout(() => {
      timer = null
      if (detached) return
      // The host says it may not run (its lock is not its own, or could not be read just now): no pass, and nothing is written.
      // One such answer is not proof the lock is gone, so look again next beat. A host that really lost it quits and detaches.
      if (port.platform.mayRun && !port.platform.mayRun()) {
        if (!paused)
          port.audit('workers_paused', { why: 'the host may not run: its lock is not its own or cannot be read' })
        paused = true
        arm()
        return
      }
      if (paused) port.audit('workers_resumed', {})
      paused = false
      pass = engine
        .pass()
        .catch((e: unknown) => port.audit('workers_tick_failed', { error: String((e as Error)?.message ?? e) }))
        .finally(arm)
    }, TICK_MS)
  }
  arm()

  // ---- submit ----------------------------------------------------------------------------------------------------------------
  const receipts = new Map<string, Promise<Receipt>>()
  const carryOut = async (id: string, thread: string, intent: WorkerIntent): Promise<Receipt> => {
    if (detached) return { id, status: 'unavailable', reason: 'detached' }
    if (paused) return { id, status: 'unavailable', reason: 'paused' }
    const refusal = await intend(engine, thread, intent)
    const state = engine.state(thread)
    if (refusal === 'no_thread_list') return { id, status: 'unavailable', reason: 'no_thread_list' }
    if (refusal) return { id, status: 'refused', reason: refusal, state }
    return { id, status: 'accepted', state }
  }

  const lifecycle: WorkerLifecycle = {
    ownedPgids() {
      return engine.ownedPgids()
    },

    submit(id, thread, intent) {
      const seen = receipts.get(id)
      if (seen) return seen
      const r = carryOut(id, thread, intent)
      receipts.set(id, r)
      if (receipts.size > RECEIPTS_KEPT) receipts.delete(receipts.keys().next().value as string)
      return r
    },

    observe() {
      return {
        async *[Symbol.asyncIterator]() {
          let last = 0
          for (;;) {
            if (latest && latest.seq > last) {
              last = latest.seq
              yield latest
              continue
            }
            if (detached) return
            await new Promise<void>((r) => {
              const prev = wake
              wake = () => {
                prev?.()
                r()
              }
            })
          }
        },
      }
    },

    events() {
      const start = base // fixed when the stream is opened, not when it is first read
      return {
        async *[Symbol.asyncIterator]() {
          let cursor = start // from the oldest the buffer held when it was opened
          for (;;) {
            if (cursor < base) {
              const count = base - cursor
              cursor = base
              yield { kind: 'dropped', count }
              continue
            }
            const e = log[cursor - base]
            if (e) {
              cursor++
              yield e
              continue
            }
            if (detached) return
            await new Promise<void>((r) => {
              const prev = eventWake
              eventWake = () => {
                prev?.()
                r()
              }
            })
          }
        },
      }
    },

    holds: (thread) => engine.holds(thread),
    liveCount: () => engine.slotCount(),

    detach() {
      // once, and also while the passes are paused: the panes are let go all the same
      detaching ??= (async () => {
        detached = true
        if (timer !== null) clock.clearTimeout(timer)
        timer = null
        await pass.catch(() => {})
        await engine.detach()
        changed()
        const w = eventWake
        eventWake = null
        w?.()
      })()
      return detaching
    },
  }
  register(lifecycle, { engine, idle: async () => pass })
  return lifecycle
}
