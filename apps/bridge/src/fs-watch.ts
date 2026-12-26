import { type FSWatcher, statSync, watch } from 'node:fs'

/**
 * A non-persistent `fs.watch` whose 'error' events are swallowed. An FSWatcher error with no listener is thrown as an
 * uncaught exception and stops the bridge; on Linux, Bun emits one when a unix socket appears in a watched
 * folder. Every caller has a poll behind its watch, so a watcher that errors costs latency, never correctness.
 */
export function quietWatch(path: string, onChange: (event?: string, file?: string | null) => void): FSWatcher {
  const w = watch(path, { persistent: false }, onChange)
  w.on('error', () => {})
  return w
}

type Closable = { close(): void }

/** The rest between two watches, for the event loop to do its other work. */
const WATCH_GAP_MS = 100

/**
 * The live bridge's folder watches, opened one after the other and only once `go()` was called (after the hello to the relay).
 * Opening one can hold the whole process for a second or more while macOS's folder service is busy, so after each the event
 * loop gets at least as long as that one took. `then` runs right after a watch was tried: what changed before it stood was never
 * reported, so the caller reads its files once more there. A watch that cannot be opened is left out (the poll still runs).
 * `first` goes ahead of all that wait.
 */
export class WatchQueue {
  private readonly waiting: Array<() => void> = []
  private going = false
  private timer: ReturnType<typeof setTimeout> | null = null

  open(make: () => Closable, then: () => void, first = false): Closable {
    let watcher: Closable | undefined
    const turn = () => {
      try {
        watcher = make()
      } catch {
        // the poll behind the watch still runs
      }
      then()
    }
    if (first) this.waiting.unshift(turn)
    else this.waiting.push(turn)
    this.next(WATCH_GAP_MS)
    return {
      close: () => {
        const at = this.waiting.indexOf(turn)
        if (at >= 0) this.waiting.splice(at, 1)
        watcher?.close()
      },
    }
  }

  go(): void {
    this.going = true
    this.next(WATCH_GAP_MS)
  }

  private next(restMs: number): void {
    if (!this.going || this.timer || this.waiting.length === 0) return
    this.timer = setTimeout(() => {
      const start = performance.now()
      try {
        this.waiting.shift()?.()
      } finally {
        this.timer = null
        this.next(Math.max(WATCH_GAP_MS, performance.now() - start))
      }
    }, restMs)
    this.timer.unref?.()
  }
}

/** In turn on the bridge's queue; at once where there is none (a command, a test of one service). */
export const openWatch = (
  queue: WatchQueue | undefined,
  make: () => Closable,
  then: () => void,
  first = false,
): Closable => {
  if (queue) return queue.open(make, then, first)
  const w = make()
  then()
  return w
}

/**
 * A watch of one file that does not lose an edit: every `intervalMs` the file is looked at (stat), and a change in its
 * time, size or identity against the last state this watch saw calls `onChange`. The baseline is taken here, at the call,
 * and the timer is our own (not `fs.watchFile`, whose own first stat is taken later and can swallow an edit made right
 * after this returns: 2 in 600 measured). The OS folder watch is not enough alone on macOS: a folder watch never sees a
 * file rewritten in place, and Bun reports the events it does see late and in batches (seconds under load, 16 s once
 * measured), so an edit could wait for the slow poll. This costs one stat per interval.
 */
export function quietWatchFile(path: string, onChange: () => void, intervalMs = 1000): { close(): void } {
  type Seen = { mtimeMs: number; size: number; ino: number }
  const look = (): Seen => {
    try {
      const { mtimeMs, size, ino } = statSync(path)
      return { mtimeMs, size, ino }
    } catch {
      return { mtimeMs: 0, size: 0, ino: 0 } // no file (yet): the file appearing is a change
    }
  }
  let seen = look()
  const timer = setInterval(() => {
    const now = look()
    const same = now.mtimeMs === seen.mtimeMs && now.size === seen.size && now.ino === seen.ino
    seen = now
    if (!same) onChange()
  }, intervalMs)
  timer.unref()
  return { close: () => clearInterval(timer) }
}
