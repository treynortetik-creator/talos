import { type FSWatcher, watch } from 'node:fs'

/**
 * A non-persistent `fs.watch` whose 'error' events are swallowed. An FSWatcher error with no listener is thrown as an
 * uncaught exception and stops the bridge; on Linux, Bun emits one when a unix socket appears in a watched
 * folder. Every caller has a poll behind its watch, so a watcher that errors costs latency, never correctness.
 */
export function quietWatch(path: string, onChange: () => void): FSWatcher {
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
