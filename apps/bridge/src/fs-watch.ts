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

/** quietWatch on each folder; one that cannot be watched is left out (the poll still runs), the others still are. */
export function quietWatchEach(paths: string[], onChange: (path: string) => void): FSWatcher[] {
  const out: FSWatcher[] = []
  for (const p of paths) {
    try {
      out.push(quietWatch(p, () => onChange(p)))
    } catch {
      // the poll behind the watch still runs
    }
  }
  return out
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
