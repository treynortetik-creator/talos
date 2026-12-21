// The clock behind the deaf-thread alarm, ported from the Mac's `DeafWatch` (DeafThread.swift) without its screen read. A thread
// whose pane shows something Talos does not recognise is refused every key by the guard; this decides when that is told (once,
// into the thread) and flagged (Needs you). Pure: the caller passes both clocks (monotonic seconds, wall seconds) and acts on
// the steps returned. The waits come from the protocol's constants when it is built, never copied here.

import { DEAF_NEEDS_YOU_AFTER_S, DEAF_NOTICE_AFTER_S } from '@talos-app/protocol'
import { DEAF_WHYS, type DeafLook, deafLookOf, isDeaf } from '../supervisor/deaf-look.ts'

export { DEAF_WHYS, type DeafLook, deafLookOf, isDeaf }

export type DeafStep = { kind: 'notice' } | { kind: 'needsYou' } | { kind: 'recovered'; sinceWall: number }

export class DeafWatch {
  noticeAfter: number
  needsYouAfter: number
  /** A clear look this long (looks no further apart than `maxGap`) ends a run. */
  recoverAfter = 10
  /** Looks further apart than this are not one stretch. */
  maxGap = 10
  observed = 0
  sinceWall: number | null = null
  /** Refused pointers in a row that are told and flagged at once, whatever the screen reads say. */
  pointerTries = 45
  refusedStreak = 0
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

  /** An owed pointer was refused for a deaf reason on this tick. After `pointerTries` in a row: told (if not yet) and flagged. */
  pointerRefused(wall: number): DeafStep[] {
    this.refusedStreak++
    if (this.refusedStreak < this.pointerTries || this.needsYou) return []
    if (this.sinceWall === null) {
      this.sinceWall = wall
      this.observed = 0
    }
    this.needsYou = true
    const out: DeafStep[] = []
    if (!this.noticed) {
      this.noticed = true
      out.push({ kind: 'notice' })
    }
    out.push({ kind: 'needsYou' })
    return out
  }

  /** The pointer went through, or nothing is owed: the streak starts over. */
  pointerNotRefused(): void {
    this.refusedStreak = 0
  }

  /** The run is over: what to say about it (only a run that was told about has anything to say). */
  end(): DeafStep[] {
    const was: DeafStep[] = this.noticed ? [{ kind: 'recovered', sinceWall: this.sinceWall ?? 0 }] : []
    this.sinceWall = null
    this.observed = 0
    this.clearSince = null
    this.clearSeen = false
    this.noticed = false
    this.needsYou = false
    this.refusedStreak = 0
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
