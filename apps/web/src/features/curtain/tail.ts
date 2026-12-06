// The live tail's timer: while the sheet is open and the tab is showing, `tick` runs every `intervalMs`, one at a time (the next waits for
// the last to finish, so a slow answer never piles up asks). A hidden tab stops it at once, and showing again asks straight away. `stop`
// (the sheet closing) ends it for good: a tick that is still in flight ends quietly. Injected timers and visibility keep it testable.

export type TailDeps = {
  /** One poll. A throw is the poll's own business: the tail goes on. */
  tick(): Promise<void>
  intervalMs: number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  hidden(): boolean
  /** Calls back when the tab is shown or hidden; returns the way to stop listening. */
  onVisibility(cb: () => void): () => void
}

export type Tail = { start(): void; stop(): void }

export function createTail(d: TailDeps): Tail {
  let running = false
  let timer: unknown
  let inflight = false
  let off: (() => void) | undefined

  const clear = () => {
    if (timer !== undefined) d.clearTimeout(timer)
    timer = undefined
  }
  const arm = (ms: number) => {
    clear()
    if (!running || d.hidden()) return
    timer = d.setTimeout(run, ms)
  }
  async function run(): Promise<void> {
    timer = undefined
    if (!running || d.hidden() || inflight) return
    inflight = true
    try {
      await d.tick()
    } catch {
      // the tick reports its own failure
    } finally {
      inflight = false
    }
    arm(d.intervalMs)
  }
  return {
    start() {
      if (running) return
      running = true
      off = d.onVisibility(() => {
        if (d.hidden()) clear()
        else if (!inflight) void run() // back on screen: ask now, not after the wait
      })
      arm(d.intervalMs)
    },
    stop() {
      running = false
      clear()
      off?.()
      off = undefined
    },
  }
}
