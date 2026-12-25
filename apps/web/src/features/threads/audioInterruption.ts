// Item 6b: which clip the end of an interruption may start again. iOS pauses the element for a call, Siri or an alarm, and the
// iPhone shell says when the interruption began and when it ended (with iOS's shouldResume). A clip counts only when the
// system paused it within INTERRUPTION_PAIR_MS of the "began", whichever the page heard first: a route change (headphones out)
// pauses it with no interruption, and a later, unrelated Siri must not undo that. The player forgets it on anything the owner
// does (play, pause, another clip, stop) and makes the last checks itself (not playing, not failed). Pure: no element, no
// platform, so the rules are tested on their own.

import type { AudioInterruption } from '../../lib/platform.ts'

/** A system pause and the shell's "began" this close together are one interruption. */
export const INTERRUPTION_PAIR_MS = 2000

/**
 * An interruption is only news when the clip does not come back: the Problem for `session-interrupted` is filed this long after
 * it began, unless it ended or the owner did something to the player first (so: it never ended).
 */
export const INTERRUPTION_REPORT_MS = 600_000

/** A page that was suspended wakes with its timers late by more than this (the stall watch's limit too). */
export const SUSPENDED_MS = 10_000
/** After a sleep the report waits this long once more for the end that is queued behind the wake. */
const SLEEP_GRACE_MS = 60_000

export type InterruptionTracker = {
  /** The element paused and nobody on the page asked (clip `key`). */
  paused(key: string | undefined): void
  /** The shell says an interruption began; `key` is the clip loaded now. */
  began(key: string | undefined): void
  /** The shell says it ended. True when clip `key` is the one it paused. Forgets either way: one end, at most one restart. */
  ended(shouldResume: boolean, key: string | undefined): boolean
  /** Waits INTERRUPTION_REPORT_MS, then calls `fire`, unless the owner acts (forget) or the interruption ends (ended, either way) first. */
  report(fire: () => void): void
  /** A report is waiting: an interruption began and has not ended. */
  pending(): boolean
  /**
   * A pause nobody asked for: `emit(false)` (a Problem) runs after INTERRUPTION_PAIR_MS, unless an interruption is pending or
   * begins (report) inside that window, then `emit(true)` (a log line only) runs instead. Play and sign-out discard the held pause.
   * Forgetting the interruption otherwise ends pairing while the timer still records the original pause.
   */
  hold(emit: (quiet: boolean) => void): void
  /** A pause is held, so an interruption beginning now owns it. */
  holding(): boolean
  /** The interruption ended some other way (the WebKit audio session left 'interrupted'). */
  cancelReport(): void
  /** `dropHeld`: also drop a held pause (a reset), not just the interruption state. */
  forget(dropHeld?: boolean): void
}

export function createInterruptionTracker(
  now: () => number = () => Date.now(),
  reportMs: number = INTERRUPTION_REPORT_MS,
): InterruptionTracker {
  let held: { key: string; beganAt: number | null; pausedAt: number | null } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  let holdEmit: ((quiet: boolean) => void) | null = null
  const unreport = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  const unhold = () => {
    if (holdTimer !== null) clearTimeout(holdTimer)
    holdTimer = holdEmit = null
  }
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
      unreport() // the interruption is over, whatever came of it (a failed restart files its own trace)
      if (!shouldResume || !h || h.beganAt === null || h.pausedAt === null) return false
      // A clock that jumped between the two reads as far apart: no restart, the safe side.
      return Math.abs(h.beganAt - h.pausedAt) <= INTERRUPTION_PAIR_MS
    },
    report(fire) {
      unreport() // a second "began" is the same interruption: one timer
      if (holdEmit) {
        holdEmit(true) // a pause still eligible for pairing belongs to this interruption
        unhold()
      }
      const armed = now()
      let graced = false
      const arm = (ms: number): void => {
        timer = setTimeout(() => {
          timer = null
          if (!graced && now() - armed - reportMs > SUSPENDED_MS) {
            graced = true // the page slept: its end may be queued behind this timer
            return arm(SLEEP_GRACE_MS)
          }
          fire()
        }, ms)
      }
      arm(reportMs)
    },
    pending: () => timer !== null,
    holding: () => holdEmit !== null,
    hold(emit) {
      if (timer !== null) return emit(true)
      unhold()
      holdEmit = emit
      const armed = now()
      const finish = () => {
        unhold()
        emit(false)
      }
      holdTimer = setTimeout(() => {
        // After suspension, let a queued interruption claim the pause for one fresh pairing window.
        if (now() - armed > INTERRUPTION_PAIR_MS + SUSPENDED_MS) holdTimer = setTimeout(finish, INTERRUPTION_PAIR_MS)
        else finish()
      }, INTERRUPTION_PAIR_MS)
    },
    cancelReport: unreport,
    forget(dropHeld = false) {
      held = null
      if (dropHeld) unhold()
      else holdEmit = null // the original timer can record the pause, but a later interruption cannot claim it
      unreport() // whatever the owner did to the player also ends the wait to report the interruption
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
  /** The interruption began while it played: a console line now, a Problem later if nothing brings the clip back. */
  interrupted(): void
  /** What he listened with is gone (headphones out): stop, and start nothing that is still being prepared. */
  routeLost(): void
  /** The clip is started again: a log line only (the success case). */
  trace(code: 'resumed'): void
  resume(): void
}

/** Item 6b: the end of a call starts again the clip the system paused (the rules: the tracker above). */
export function interruptionHandler(
  calls: InterruptionTracker,
  host: InterruptionHost,
): (e: AudioInterruption) => void {
  return (e) => {
    const key = host.key()
    if (e.phase === 'routeLost') {
      // Never on through the phone's own speaker: not by a retry, and not at the end of a call either.
      calls.forget(true)
      return host.routeLost()
    }
    if (e.phase === 'began') {
      if (host.playing() || calls.holding()) host.interrupted()
      calls.began(key)
      return
    }
    if (!calls.ended(e.shouldResume, key) || host.playing() || !host.startable()) return // playing again, or nothing to play
    host.trace('resumed') // (ended() above already cancelled the pending report)
    host.resume()
  }
}

/** WebKit's audio session API says when the system interrupts the page's audio (not every browser has it). */
export function watchAudioSession(onInterrupted: () => void, onEnded: () => void): void {
  try {
    const session = (navigator as unknown as { audioSession?: EventTarget & { state?: string } }).audioSession
    session?.addEventListener?.('statechange', () => (session.state === 'interrupted' ? onInterrupted() : onEnded()))
  } catch {
    /* no audio session API */
  }
}
