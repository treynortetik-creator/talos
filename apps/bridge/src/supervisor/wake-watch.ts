import { type FSWatcher, type WatchListener, watch } from 'node:fs'
import { basename, join } from 'node:path'
import { ensureDir } from '../fsutil.ts'
import { holdsLock } from './lock.ts'

/**
 * The file names that mean "somebody is waiting for the supervisor": Main's wake and command, a thread's wake, control,
 * command and stop, and Main's Stop request. The supervisor writes other files in the same folders itself, so only these
 * names count; anything else would wake it in circles.
 */
const WAKE_NAMES = new Set([
  'main-sdk-wake',
  'main-command',
  'wake',
  'warm', // a thread the owner is typing into (sdk-thread/warm.ts)
  'control',
  'command',
  'stop',
  '.main-control',
])

type WatchFn = (path: string, o: { persistent: false; recursive?: boolean }, l: WatchListener<string>) => FSWatcher

/**
 * Calls `onWake` shortly after one of those files changes, so a wake is taken in milliseconds instead of at the next pass of
 * the timer. Events within `joinMs` of each other make one call. A folder that cannot be watched is left out: the timer
 * pass behind this still looks, so a missed or late event (Bun has reported them seconds late) costs latency, never a wake.
 * Nothing runs while nothing changes.
 */
export function watchWakes(o: { home: string; onWake: () => void; joinMs?: number; watchFn?: WatchFn }): {
  close(): void
} {
  const watchFn = o.watchFn ?? (watch as WatchFn)
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  const hit = () => {
    if (closed || timer) return
    timer = setTimeout(() => {
      timer = null
      if (!closed) o.onWake()
    }, o.joinMs ?? 20)
    timer.unref?.()
  }
  const watchers: FSWatcher[] = []
  for (const [dir, recursive] of [
    ['run', false],
    ['sdk-host-requests', false],
    ['workers', true],
  ] as const) {
    const path = join(o.home, dir)
    try {
      ensureDir(path)
      const w = watchFn(path, { persistent: false, recursive }, (_event, name) => {
        if (name && WAKE_NAMES.has(basename(String(name)))) hit()
      })
      w.on('error', () => {})
      watchers.push(w)
    } catch {
      // the timer pass still runs
    }
  }
  return {
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      for (const w of watchers) w.close()
    },
  }
}

/**
 * What a watched file may start at once: what the timer's pass may, so nothing from a supervisor that is stopping or no longer
 * holds the home, and nothing while the owner's Stop is carried out (`pollControl`). What is refused stays in its file.
 */
export function gatedWake(
  o: {
    home: string
    stopping: () => boolean
    pollControl: () => Promise<boolean>
    audit: (event: string, fields: Record<string, string>) => void
  },
  run: () => void,
): () => void {
  const pass = async () => {
    if (o.stopping() || !holdsLock(o.home) || !(await o.pollControl()) || o.stopping()) return
    run()
  }
  return () => void pass().catch((e) => o.audit('tick_failed', { error: String((e as Error)?.message ?? e) }))
}

/** `fn` never runs twice at once: calls while it runs make one more run after it. A throw is logged as `tick_failed`. */
export function noOverlap(
  fn: () => Promise<void>,
  audit: (event: string, fields: Record<string, string>) => void,
): () => void {
  let running = false
  let again = false
  const run = () => {
    if (running) {
      again = true
      return
    }
    running = true
    again = false
    void fn()
      .catch((e) => audit('tick_failed', { error: String((e as Error)?.message ?? e) }))
      .finally(() => {
        running = false
        if (again) run()
      })
  }
  return run
}
