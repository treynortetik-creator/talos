// Notices when this process's event loop froze (node and bun only: import it as `@talos-app/protocol/event-loop-stall`).
// The relay and the bridge both run it, so a dropped connection can be matched to a freeze afterwards.
//
// A one-second timer that fires late says the loop did not run. That alone is not a freeze: the timer is just as late after the
// computer slept. So a late timer counts as a stall only when the process was also at work for that time. Node says so itself
// (event loop utilisation: time not spent waiting for events). Bun has no true reading, so there it is the CPU time used, which
// cannot see a call that blocks without using CPU (a child process waited for, a slow disk). Such a gap is reported as
// `unexplained`, never as a stall.

export const STALL_TICK_MS = 1_000
/** A gap this long is worth a log line. */
export const STALL_LOG_MS = 2_000
/** A stall this long can drop a connection or a request: it is filed as a problem. */
export const STALL_PROBLEM_MS = 5_000
/** The part of the gap that must be work. Loop time covers all of a freeze; CPU time covers less, as other programs take turns. */
const LOOP_SHARE = 0.9
const CPU_SHARE = 0.5

export type LoopReading = {
  /** A clock that never goes back (ms). */
  now: number
  /** CPU time this process has used (ms). */
  cpu: number
  /** Time the event loop was not waiting for events (ms); absent where the runtime does not say (Bun). */
  active?: number
}

export type LoopGap = {
  /** How late the timer was (ms). */
  ms: number
  cpuMs: number
  /** `stall`: the process was busy and answered nothing. `unexplained`: a call that blocked without using CPU, or the computer slept. */
  kind: 'stall' | 'unexplained'
  longest?: { label: string; ms: number }
}

/** One watch, one interval. Only fixed labels and elapsed time survive a call, even if it throws. */
export class LoopSteps<Label extends string> {
  private longest: LoopGap['longest']

  time<T>(label: Label, fn: () => T): T {
    const start = performance.now()
    try {
      return fn()
    } finally {
      const ms = performance.now() - start
      if (!this.longest || ms > this.longest.ms) this.longest = { label, ms }
    }
  }

  take() {
    const step = this.longest
    this.longest = undefined
    return step
  }
}

/** Test seams. Production passes nothing. */
export type LoopWatchSeams = {
  read?: () => LoopReading
  /** Runs `fn` once after `ms`; returns the cancel. */
  schedule?: (fn: () => void, ms: number) => () => void
}

export function readLoop(): LoopReading {
  const cpu = process.cpuUsage()
  const reading: LoopReading = { now: performance.now(), cpu: (cpu.user + cpu.system) / 1000 }
  const utilisation = (performance as { eventLoopUtilization?: () => { active: number } }).eventLoopUtilization
  // Bun gains this function once anything loads node:perf_hooks, but it always answers 0: every freeze would pass for sleep
  if (!process.versions.bun && typeof utilisation === 'function') reading.active = utilisation.call(performance).active
  return reading
}

const unrefTimeout = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms)
  ;(timer as { unref?: () => void }).unref?.() // never keeps a stopping process alive
  return () => clearTimeout(timer)
}

/** Calls `onGap` after each gap of STALL_LOG_MS or more, once the loop runs again. Returns the stop. */
export function watchEventLoop(
  onGap: (gap: LoopGap) => void,
  seams: LoopWatchSeams = {},
  steps?: LoopSteps<string>,
): () => void {
  const read = seams.read ?? readLoop
  const schedule = seams.schedule ?? unrefTimeout
  steps?.take()
  let last = read()
  let stopped = false
  let cancel = () => {}
  const tick = () => {
    if (stopped) return
    const now = read()
    const longest = steps?.take()
    const ms = now.now - last.now - STALL_TICK_MS
    const cpuMs = now.cpu - last.cpu
    const busy =
      now.active !== undefined && last.active !== undefined
        ? now.active - last.active >= ms * LOOP_SHARE
        : cpuMs >= ms * CPU_SHARE
    last = now
    cancel = schedule(tick, STALL_TICK_MS) // before the callback: one that throws must not end the watch
    if (ms >= STALL_LOG_MS)
      onGap({
        ms: Math.round(ms),
        cpuMs: Math.round(cpuMs),
        kind: busy ? 'stall' : 'unexplained',
        ...(longest && { longest }),
      })
  }
  cancel = schedule(tick, STALL_TICK_MS)
  return () => {
    stopped = true
    cancel()
  }
}

/** The log line and, for a long stall, the problem report: the same words and limits on the relay and on the Mac. */
export function reportLoopGap(
  gap: LoopGap,
  o: {
    who: 'bridge' | 'relay'
    log: (level: 'info' | 'warn', msg: string, fields: Record<string, number>) => void
    problem: (p: { name: string; message: string }) => void
  },
): void {
  const fields = { ms: gap.ms, cpu_ms: gap.cpuMs }
  if (gap.kind === 'unexplained') {
    o.log('info', 'event loop gap with little CPU use: a call that blocked, or the computer slept', fields)
    return
  }
  // warn, never error: an error line is filed as a problem of its own
  o.log('warn', 'event loop stalled: nothing was answered meanwhile', fields)
  if (gap.ms < STALL_PROBLEM_MS) return
  const detail =
    gap.longest && gap.longest.ms >= gap.ms / 2
      ? `The longest step was ${gap.longest.label} (${Math.round(gap.longest.ms)} ms).`
      : `Look in the ${o.who} log just before this time for what it was doing.`
  o.problem({
    name: 'event loop stall',
    message: `The ${o.who} froze for ${Math.round(gap.ms / 1000)} s and answered nothing, so a connection may have dropped. ${detail}`,
  })
}
