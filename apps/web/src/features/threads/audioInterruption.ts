// Item 6b: which clip the end of an interruption may start again. iOS pauses the element for a call, Siri or an alarm, and the
// iPhone shell says when the interruption began and when it ended (with iOS's shouldResume). A clip counts only when the
// system paused it within INTERRUPTION_PAIR_MS of the "began", whichever the page heard first: a route change (headphones out)
// pauses it with no interruption, and a later, unrelated Siri must not undo that. The player forgets it on anything the owner
// does (play, pause, another clip, stop) and makes the last checks itself (not playing, not failed). Pure: no element, no
// platform, so the rules are tested on their own.

import type { AudioInterruption } from '../../lib/platform.ts'

/** A system pause and the shell's "began" this close together are one interruption. */
export const INTERRUPTION_PAIR_MS = 2000

export type InterruptionTracker = {
  /** The element paused and nobody on the page asked (clip `key`). */
  paused(key: string | undefined): void
  /** The shell says an interruption began; `key` is the clip loaded now. */
  began(key: string | undefined): void
  /** The shell says it ended. True when clip `key` is the one it paused. Forgets either way: one end, at most one restart. */
  ended(shouldResume: boolean, key: string | undefined): boolean
  forget(): void
}

export function createInterruptionTracker(now: () => number = () => Date.now()): InterruptionTracker {
  let held: { key: string; beganAt: number | null; pausedAt: number | null } | null = null
  const same = (key: string | undefined) => (held && held.key === key ? held : null)
  return {
    paused(key) {
      held = key ? { key, beganAt: same(key)?.beganAt ?? null, pausedAt: now() } : null
    },
    began(key) {
      held = key ? { key, beganAt: now(), pausedAt: same(key)?.pausedAt ?? null } : null
    },
    ended(shouldResume, key) {
      const h = same(key)
      held = null
      if (!shouldResume || !h || h.beganAt === null || h.pausedAt === null) return false
      // A clock that jumped between the two reads as far apart: no restart, the safe side.
      return Math.abs(h.beganAt - h.pausedAt) <= INTERRUPTION_PAIR_MS
    },
    forget() {
      held = null
    },
  }
}

/** What the player lends the handler of the shell's interruption events. */
export type InterruptionHost = {
  /** The row key of the loaded clip. */
  key(): string | undefined
  playing(): boolean
  /** Nothing else is starting it and it has not failed to load. */
  startable(): boolean
  trace(code: 'session-interrupted' | 'resumed'): void
  resume(): void
}

/** Item 6b: the end of a call starts again the clip the system paused (the rules: the tracker above). */
export function interruptionHandler(
  calls: InterruptionTracker,
  host: InterruptionHost,
): (e: AudioInterruption) => void {
  return (e) => {
    const key = host.key()
    if (e.phase === 'began') {
      if (host.playing()) host.trace('session-interrupted')
      calls.began(key)
      return
    }
    if (!calls.ended(e.shouldResume, key) || host.playing() || !host.startable()) return // playing again, or nothing to play
    host.trace('resumed')
    host.resume()
  }
}
