// When the app may start playing a long message read in pieces (service.ts runPieces). The pieces are made a few at a time
// while the first plays; a voice slower than its own speech (or one whose pieces grow faster than it makes them) would run dry
// halfway and leave the owner in silence. So the first pieces are held back until a forecast says playing from now never has
// to wait: from the pieces made so far it fits a cost per call (a fixed start plus a cost per second of sound, times
// SPEAK_RATE_MARGIN), lets the remaining pieces be made by the workers in order, and plays them from now. Once the first piece
// is out, every later one goes out as soon as it is made. A voice faster than its speech starts at the first piece, as before.
// Pure: the caller passes the clock and says when each piece started and ended.
import type { AttachmentRefT } from '@talos-app/protocol'

/** The forecast's cost is this much above what was measured. */
export const SPEAK_RATE_MARGIN = 1.15
/** A forecast pause up to this long still counts as no pause (the app asks for new pieces about this often). */
export const SPEAK_GAP_SLACK_MS = 500

export class PieceGate {
  private held: AttachmentRefT[] = []
  private open = false
  private readonly chars: number[]
  private readonly startAt: Array<number | undefined> = []
  private readonly doneAt: Array<number | undefined> = []
  private readonly soundMs: Array<number | undefined> = []

  constructor(
    private now: () => number,
    chunks: string[],
    private workers: number,
  ) {
    this.chars = chunks.map((c) => Array.from(c).length)
  }

  /** Piece `i` began to be made (it holds a place now), perhaps again after `cut`. */
  started(i: number): void {
    this.startAt[i] = this.now()
  }

  /** Piece `i` was stopped before it was made and waits for a place again: that time is no cost of the voice. */
  cut(i: number): void {
    this.startAt[i] = undefined
  }

  /** Piece `i` is made and uploaded (listed in order): the pieces the app may have now, none while they are held. */
  add(i: number, ref: AttachmentRefT): AttachmentRefT[] {
    this.held.push(ref)
    this.doneAt[i] = this.now()
    this.startAt[i] ??= this.doneAt[i]
    const ms = ref.duration_ms
    if (ms === undefined || ms <= 0)
      this.open = true // no length to forecast with: out at once, as before
    else this.soundMs[i] = ms
    if (!this.open && i + 1 < this.chars.length && this.pauses()) return []
    this.open = true
    return this.held.splice(0)
  }

  /** Every piece is made: whatever is still held. */
  rest(): AttachmentRefT[] {
    return this.held.splice(0)
  }

  /** Whether playing from now, with the rest made as forecast, would have to wait somewhere. */
  private pauses(): boolean {
    const now = this.now()
    const done = this.chars.map((_, i) => i).filter((i) => this.soundMs[i] !== undefined)
    const madeChars = done.reduce((n, i) => n + (this.chars[i] as number), 0)
    const madeMs = done.reduce((n, i) => n + (this.soundMs[i] as number), 0)
    const perChar = madeMs / Math.max(1, madeChars)
    const sound = this.chars.map((c, i) => this.soundMs[i] ?? c * perChar)
    const cost = this.fit(done)
    // the workers: each piece already started ends as forecast; the rest start in order as a worker comes free
    const ready: number[] = []
    const free: number[] = []
    for (const [i, s] of sound.entries()) {
      const at = this.doneAt[i]
      if (at !== undefined) {
        ready[i] = at
        continue
      }
      const began = this.startAt[i]
      if (began !== undefined) {
        ready[i] = Math.max(now, began + cost(s))
        free.push(ready[i] as number)
        continue
      }
      while (free.length < this.workers) free.push(now)
      free.sort((a, b) => a - b)
      const start = free.shift() as number
      ready[i] = start + cost(s)
      free.push(ready[i] as number)
    }
    let t = now
    for (const [i, s] of sound.entries()) {
      const start = Math.max(t, ready[i] as number)
      if (i > 0 && start - t > SPEAK_GAP_SLACK_MS) return true
      t = start + s
    }
    return false
  }

  /** A call's cost for a piece of `s` ms of sound: a fixed start plus a cost per ms, fitted to the pieces made. */
  private fit(done: number[]): (s: number) => number {
    const pts = done.map((i) => ({
      s: this.soundMs[i] as number,
      c: (this.doneAt[i] as number) - (this.startAt[i] as number),
    }))
    let a = 0
    let b = Math.max(...pts.map((p) => p.c / p.s))
    if (pts.length >= 2) {
      const ms = pts.reduce((n, p) => n + p.s, 0) / pts.length
      const mc = pts.reduce((n, p) => n + p.c, 0) / pts.length
      const vs = pts.reduce((n, p) => n + (p.s - ms) ** 2, 0)
      if (vs > 0) {
        const slope = pts.reduce((n, p) => n + (p.s - ms) * (p.c - mc), 0) / vs
        if (slope >= 0) {
          b = slope
          a = Math.max(0, mc - slope * ms)
        }
      }
    }
    return (s) => (a + b * s) * SPEAK_RATE_MARGIN
  }
}
