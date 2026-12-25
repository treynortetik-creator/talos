// The clock behind the deaf-thread alarm, ported from the Mac's `DeafWatch` (DeafThread.swift) without its screen read. A thread
// whose pane shows something Talos does not recognise is refused every key by the guard; this decides when that is listed and
// when it is stuck (a restart, or Needs you). Pure: the caller passes both clocks (monotonic seconds, wall seconds) and acts on
// the steps returned. The waits come from the protocol's constants when it is built, never copied here.

import { DEAF_NEEDS_YOU_AFTER_S, DEAF_NOTICE_AFTER_S } from '@talos-app/protocol'
import { DEAF_WHYS, type DeafLook, deafLookOf, isDeaf } from '../supervisor/deaf-look.ts'

export { DEAF_WHYS, type DeafLook, deafLookOf, isDeaf }

export type DeafStep = { kind: 'notice' } | { kind: 'needsYou' } | { kind: 'recovered'; sinceWall: number }

/** The conversation or a helper's was written to within this: at work. */
const MOVED_WITHIN_S = 60
/** A pane that draws is at work this long after the last such write: one command may run 10 minutes without a line. */
const LONGEST_SILENCE_S = 900

/**
 * Whether the session is at work, so that a screen Talos does not know is no sign that it is stuck. `silentS`: seconds since its
 * conversation or a helper's was last written to, else since the turn on file began; null when neither is known. The drawing alone is
 * not enough: a stuck pane that repaints reads as busy for ever (#1588). DeafThread.swift `atWork`, the same.
 */
export const atWork = (silentS: number | null, busy: boolean): boolean =>
  silentS !== null && (silentS < MOVED_WITHIN_S || (busy && silentS < LONGEST_SILENCE_S))

export class DeafWatch {
  noticeAfter: number
  needsYouAfter: number
  /** A clear look this long (looks no further apart than `maxGap`) ends a run. */
  recoverAfter = 10
  /** Looks further apart than this are not one stretch. */
  maxGap = 10
  observed = 0
  sinceWall: number | null = null
  noticed = false
  needsYou = false
  refusals: number[] = []
  private lastLook: number | null = null
  private clearSince: number | null = null
  private clearSeen = false

  constructor(noticeAfter: number = DEAF_NOTICE_AFTER_S, needsYouAfter: number = DEAF_NEEDS_YOU_AFTER_S) {
    this.noticeAfter = noticeAfter
    this.needsYouAfter = needsYouAfter
  }

  /** One look: `deaf` says the screen is one Talos does not type into. Returns what became due, in order. */
  observe(deaf: boolean, awake: number, wall: number): DeafStep[] {
    const gap = this.lastLook === null ? 0 : awake - this.lastLook
    const apart = gap > this.maxGap
    this.lastLook = awake
    const out: DeafStep[] = []
    if (this.sinceWall !== null && apart && this.clearSeen) out.push(...this.end())
    if (!deaf) {
      if (this.sinceWall === null) return out
      this.clearSeen = true
      const from = (apart ? null : this.clearSince) ?? awake
      this.clearSince = from
      if (awake - from >= this.recoverAfter) out.push(...this.end())
      return out
    }
    this.clearSince = null
    this.clearSeen = false
    if (this.sinceWall === null) {
      this.sinceWall = wall
      this.observed = 0
    } else if (!apart) this.observed += gap
    if (!this.noticed && this.observed >= this.noticeAfter) {
      this.noticed = true
      out.push({ kind: 'notice' })
    }
    if (!this.needsYou && this.observed >= this.needsYouAfter) {
      this.needsYou = true
      if (!this.noticed) {
        this.noticed = true
        out.push({ kind: 'notice' }) // told before it is flagged, even when both waits pass in one look
      }
      out.push({ kind: 'needsYou' })
    }
    return out
  }

  /** The run is over: what to say about it (only a run that was flagged has anything to say). */
  end(): DeafStep[] {
    const was: DeafStep[] = this.noticed ? [{ kind: 'recovered', sinceWall: this.sinceWall ?? 0 }] : []
    this.sinceWall = null
    this.observed = 0
    this.clearSince = null
    this.clearSeen = false
    this.noticed = false
    this.needsYou = false
    return was
  }

  /** A key was refused for a deaf reason (an actual attempt). */
  countRefusal(wall: number): void {
    this.refusals.push(wall)
    this.prune(wall)
  }

  refusalsInLastHour(wall: number): number {
    return this.refusals.filter((t) => wall - t < 3600 && t <= wall + 60).length
  }

  private prune(wall: number): void {
    this.refusals = this.refusals.filter((t) => wall - t < 3600)
    if (this.refusals.length > 5000) this.refusals.splice(0, this.refusals.length - 5000) // a key a second for an hour is 3,600
  }

  /** Whole minutes since the run began, at least 1 once it has begun; null when it has not. */
  minutes(): number | null {
    return this.sinceWall === null ? null : Math.max(1, Math.floor(this.observed / 60))
  }
}
