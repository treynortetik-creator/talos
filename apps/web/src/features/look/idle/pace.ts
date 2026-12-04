// How often the idle scene draws, and what it gives up when drawing costs too much. The aim is 24 frames a second; the browser's
// own callbacks come at the screen's rate (60 or 120 a second), so a frame is due on a running schedule (not "elapsed since the
// last draw"), which averages 24 whatever the screen's rate. If the work of the frames themselves is too much for the budget the
// scene steps down: first the render resolution, then the frame rate. It never steps back up in the same showing.
// Pure: tested with plain numbers.

export interface Level {
  fps: number
  /** share of the device's pixel ratio the jar is drawn at (never below 1 device pixel per CSS pixel) */
  quality: number
}
export const LEVELS: readonly Level[] = [
  { fps: 24, quality: 1 },
  { fps: 24, quality: 0.75 },
  { fps: 16, quality: 0.75 },
  { fps: 12, quality: 0.5 },
]
/** Of a frame's slot, the share the draw itself may take on average before the scene steps down. */
export const BUDGET_SHARE = 0.7
/** How many recent draws the average is over. */
export const WINDOW = 24
/** Early by up to this much is on time (half a 60 Hz callback). */
const SLACK_MS = 8

export class FramePacer {
  private level = 0
  private due = Number.NaN
  private costs: number[] = []

  get current(): Level {
    return LEVELS[this.level] as Level
  }

  /** Whether a frame is due at `nowMs` (the callback's timestamp). Call `drawn` after drawing it. */
  shouldDraw(nowMs: number): boolean {
    const slot = 1000 / this.current.fps
    if (Number.isNaN(this.due)) this.due = nowMs
    if (nowMs < this.due - SLACK_MS) return false
    this.due += slot
    if (nowMs > this.due) this.due = nowMs + slot // far behind (a stall, a hidden spell): start the schedule again, never burst
    return true
  }

  /** Notes what one draw cost. Returns the new level when the scene should step down, else null. */
  drawn(costMs: number): Level | null {
    this.costs.push(costMs)
    if (this.costs.length < WINDOW) return null
    const avg = this.costs.reduce((a, b) => a + b, 0) / this.costs.length
    this.costs = []
    if (avg <= BUDGET_SHARE * (1000 / this.current.fps) || this.level >= LEVELS.length - 1) return null
    this.level++
    return this.current
  }
}
