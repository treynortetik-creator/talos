// The timeline of one thread switch. It owns no pixels: the page side (`Dom`) and the 3D side (`Stage`) are handed in, so the
// order of events, the fallbacks and the clean-up are testable on a fake clock.
//
//   leave   0 -  500 ms  the old view shrinks into its panel (compositor animation); the jar's panels are drawn meanwhile and it pulls back
//   turn  500 - 1200 ms  the jar turns and leans to the new panel; the old picture is gone, only the jar is on screen
//   arrive 1200 - 1600   the real new view grows out of its panel to the whole screen, with a small overshoot; the jar is removed
// (at LOOK_SPEED 1; every phase scales with it. The header title's zoom, from the lift, is its own: headerZoom.ts)
//
// The screen's own animation frames run only from the moment the jar is ready until the switch is over. No timer or frame
// callback outlives `finish()`; the stage's `dispose()` ends that switch's part of the 3D (the kept stage itself, with its
// renderer and textures, is loadStage.ts's, built in idle time and released when the page hides).
import { CROSSFADE_MS } from './crossfade.ts'

/**
 * Browser specs set these before the page loads (addInitScript), so a loaded CI machine can't make a switch "slow" or "late" by
 * speed alone; nothing in the app sets them. The slow and late rules themselves are unit-tested on a fake clock.
 */
const testOverride = (key: '__talosLookSlowFrameMs' | '__talosLookStageWaitMs'): number | undefined => {
  const v = (globalThis as Record<string, unknown>)[key]
  return typeof v === 'number' && v > 0 ? v : undefined
}

import { LIFT_SHARE, restRect } from './framing.ts'
import { SLOT_SPECS, type SlotSpec } from './jarSpec.ts'
import { type LookMemory, lookMemory } from './memory.ts'
import type { Clock, Dom, Endpoint, Mode, Stage, Viewport } from './types.ts'

/** How fast a switch plays: 1 is the default (1.6 s in all), 2 twice as fast. The one number the look's pace is set from. */
export const LOOK_SPEED = 1
/** The three phases at a speed, in ms (a phone owner said the first version, 1.2 s, was too fast to follow). */
export function phasesAt(speed: number) {
  return { leaveMs: Math.round(500 / speed), turnMs: Math.round(700 / speed), arriveMs: Math.round(400 / speed) }
}

export const TIMING = {
  ...phasesAt(LOOK_SPEED),
  /** how long past the end of the leave the jar may still be building before the switch gives up on 3D */
  stageWaitMs: 300,
  /** The first frames after the canvas is attached carry the shader compile and the texture upload: they are not timed. */
  warmupFrames: 2,
  /** The next frames are timed; their MEDIAN gap above `slowFrameMs` makes the switch a slow one. */
  sampleFrames: 6,
  slowFrameMs: 50,
  /** Slow switches in a row before the session stops trying 3D. */
  slowStrikes: 2,
  /** A switch cut short by fewer timed frames than `sampleFrames` is judged by its frames so far if there were at least this many. */
  shortJudgeFrames: 3,
} as const
/** Of the arrive: the lift of the panel off the jar, then the stretch of the live screen. */
export const LIFT_MS = LIFT_SHARE * TIMING.arriveMs
export const TOTAL_MS = TIMING.leaveMs + TIMING.turnMs + TIMING.arriveMs

/** What one switch did, for the debug line (numbers and words only). */
export interface SwitchReport {
  path: '3d' | 'crossfade'
  why: 'ok' | 'slow-strike' | 'slow' | 'late' | 'not-ready' | 'gl-fail' | 'chunk' | 'gl-lost'
  /** start to the jar's panels being ready */
  prepMs?: number
  /** the canvas attached to the first frame */
  firstMs?: number
  medianMs?: number
}

export interface Plan {
  mode: Mode
  from: Endpoint
  to: Endpoint
  /** The name of the thread on each other panel (by slot index), for the panels that show only a name. */
  names?: Record<number, string>
}
export type State = 'idle' | 'leave' | 'turn' | 'arrive' | 'crossfade'

export interface Deps {
  clock: Clock
  dom: Dom
  viewport(): Viewport
  /** Loads the 3D chunk and builds the stage; rejects when it cannot. */
  loadStage(plan: Plan, vp: Viewport): Promise<Stage>
  /** Whether the kept stage is built (default: yes). A switch that starts before it is the short crossfade, for that switch only. */
  stageReady?(): boolean
  /** Asked for when a switch finds the kept stage not built (a lost context, a chunk that failed): builds it for the next switch. */
  warm?(): void
  /** Called once as each switch ends, with what it did. Must not throw into the switch (it is guarded anyway). */
  report?(r: SwitchReport): void
  memory?: LookMemory
  /** Whether the page is in the background (default: document.hidden). Nothing learned while it is says anything about the device. */
  hidden?(): boolean
  /** Calls `cb` whenever the page's visibility changes; returns the unsubscribe (default: document's visibilitychange). Frames stop
   *  while the page is hidden, so a short trip to the app switcher would otherwise go unseen and its long frame gap read as slow. */
  onVisibility?(cb: () => void): () => void
}

interface Run {
  id: number
  plan: Plan
  t0: number
  stage: Stage | null
  raf: unknown
  timers: unknown[]
  lifted: boolean
  arrived: boolean
  hidden: boolean
  last: number | null
  /** frames drawn since the canvas was attached */
  frames: number
  /** the stage's panels are drawn and uploaded (the jar itself is on screen from the start) */
  ready: boolean
  /** the longest gap between two frames since the panels were ready */
  maxGap: number
  prepMs?: number
  attachedAt?: number
  firstMs?: number
  medianMs?: number
  verdict: 'ok' | 'slow-strike' | 'slow'
  /** set when the switch fell back: why */
  fell?: SwitchReport['why']
  /** the page was in the background at some point while this switch was timed */
  sawHidden: boolean
  gaps: number[]
  done: boolean
  /** stops listening for the page being hidden (set while the switch is timed) */
  offVisibility: (() => void) | null
}

export class TransitionController {
  state: State = 'idle'
  private run: Run | null = null
  private seq = 0
  constructor(private readonly d: Deps) {}

  get busy(): boolean {
    return this.run !== null
  }

  start(plan: Plan): void {
    if (this.run) this.finishNow() // a second switch jumps to the end of the first
    const { clock, dom } = this.d
    const run: Run = {
      id: ++this.seq,
      plan,
      t0: clock.now(),
      stage: null,
      raf: null,
      timers: [],
      lifted: false,
      arrived: false,
      hidden: false,
      last: null,
      frames: 0,
      ready: false,
      maxGap: 0,
      verdict: 'ok',
      sawHidden: false,
      gaps: [],
      done: false,
      offVisibility: null,
    }
    run.offVisibility = this.watchVisibility(() => {
      if (this.isHidden()) run.sawHidden = true
    })
    this.run = run
    dom.begin('amphora')
    this.state = 'leave'
    if (this.d.stageReady && !this.d.stageReady()) {
      run.timers.push(clock.setTimeout(() => this.finish(run), CROSSFADE_MS + 300))
      try {
        this.d.warm?.()
      } catch {}
      this.fallback(run, 'not-ready')
      return
    }
    const vp = this.d.viewport()
    dom.leave(restRect(SLOT_SPECS[plan.from.slot.index] as SlotSpec, vp), TIMING.leaveMs)
    this.d.loadStage(plan, vp).then(
      (stage) => this.stageReady(run, stage),
      (e) => this.fallback(run, (e as { code?: string } | null)?.code === 'not-ready' ? 'not-ready' : 'no-webgl'),
    )
    run.timers.push(
      clock.setTimeout(
        () => {
          if (!run.ready) this.fallback(run, 'late')
        },
        TIMING.leaveMs + (testOverride('__talosLookStageWaitMs') ?? TIMING.stageWaitMs),
      ),
      // a hidden tab stops animation frames: the switch still ends
      clock.setTimeout(() => this.finish(run), TOTAL_MS + 300),
    )
  }

  /** Ends whatever is running at once: the layer goes, the real view is as it is. Safe to call at any time. */
  finishNow(): void {
    if (this.run) this.finish(this.run)
  }

  private stageReady(run: Run, stage: Stage) {
    if (run.done || this.run !== run || run.stage || this.state === 'crossfade') {
      stage.dispose()
      return
    }
    run.stage = stage
    // the jar is on screen from here, over blank panels; the frames before the panels are drawn show only the leave
    this.d.dom.attachStage(stage.canvas)
    run.raf = this.d.clock.raf(() => this.tick(run))
    const ready = () => {
      if (run.done || run.stage !== stage) return
      run.ready = true
      const now = this.d.clock.now()
      run.prepMs = now - run.t0
      // the frames are timed from here: those while the panels were being drawn say nothing about the device
      run.attachedAt = now
      run.frames = 0
      run.last = null
      run.gaps = []
      run.maxGap = 0
    }
    if (!stage.ready) ready()
    else
      stage.ready.then(ready, (e) =>
        this.fallback(run, (e as { code?: string } | null)?.code === 'not-ready' ? 'not-ready' : 'no-webgl'),
      )
  }

  private tick(run: Run) {
    if (run.done || !run.stage) return
    const { clock, dom } = this.d
    const now = clock.now()
    const e = now - run.t0
    if (this.isHidden()) run.sawHidden = true
    if (!run.ready) {
      run.stage.frame('leave', Math.min(1, e / TIMING.leaveMs))
      run.raf = clock.raf(() => this.tick(run))
      return
    }
    run.frames++
    if (run.last !== null) run.maxGap = Math.max(run.maxGap, now - run.last)
    if (run.firstMs === undefined && run.attachedAt !== undefined) run.firstMs = now - run.attachedAt
    if (run.last !== null && run.frames > TIMING.warmupFrames && run.gaps.length < TIMING.sampleFrames) {
      run.gaps.push(now - run.last)
      if (run.gaps.length === TIMING.sampleFrames) this.judge(run)
    }
    run.last = now
    if (e >= TOTAL_MS) return this.finish(run)
    if (e < TIMING.leaveMs) {
      this.state = 'leave'
      run.stage.frame('leave', e / TIMING.leaveMs)
    } else if (e < TIMING.leaveMs + TIMING.turnMs) {
      if (!run.hidden) {
        run.hidden = true
        dom.hideOutgoing()
      }
      this.state = 'turn'
      run.stage.frame('turn', (e - TIMING.leaveMs) / TIMING.turnMs)
    } else {
      if (!run.hidden) {
        run.hidden = true
        dom.hideOutgoing()
      }
      this.state = 'arrive'
      if (!run.lifted) {
        run.lifted = true
        dom.lift(TIMING.arriveMs)
      }
      const t = (e - TIMING.leaveMs - TIMING.turnMs) / TIMING.arriveMs
      if (!run.arrived && t >= LIFT_SHARE) {
        // the swap: the panel is flat, on the screen's own rectangle; the live screen takes over exactly there
        run.arrived = true
        run.stage.frame('arrive', LIFT_SHARE)
        dom.arrive(
          restRect(SLOT_SPECS[run.plan.to.slot.index] as SlotSpec, this.d.viewport()),
          TIMING.arriveMs - LIFT_MS,
        )
      } else run.stage.frame('arrive', t)
    }
    run.raf = clock.raf(() => this.tick(run))
  }

  /**
   * The timed frames of one switch: their median gap against the limit. A sample taken across a hidden period, or with a gap of a
   * second or more (a suspended page), says nothing about the device. Only `slowStrikes` slow switches in a row are held against
   * the device for the session; a switch that measured fine clears the count.
   */
  private judge(run: Run) {
    if (run.sawHidden || Math.max(...run.gaps) >= 1000) return
    const sorted = [...run.gaps].sort((a, b) => a - b)
    const mid = sorted.length >> 1
    const median =
      sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
    this.strike(run, median)
  }

  /**
   * A switch that ended before six frames could be timed (the jar came up late and the phone draws a frame in 100 ms or more) is
   * judged by the frames it did draw: the time from the panels being ready to the last frame, per frame. Without this, a phone slow
   * enough never to time six frames would never be judged and would stay on a stuttering jar for good.
   */
  private judgeShort(run: Run) {
    if (run.fell || !run.ready || run.medianMs !== undefined || run.attachedAt === undefined || run.last === null)
      return
    if (run.sawHidden || this.isHidden() || run.frames < TIMING.shortJudgeFrames || run.maxGap >= 1000) return
    this.strike(run, (run.last - run.attachedAt) / run.frames)
  }

  private strike(run: Run, ms: number) {
    const m = this.d.memory ?? lookMemory
    run.medianMs = ms
    if (ms > (testOverride('__talosLookSlowFrameMs') ?? TIMING.slowFrameMs)) {
      m.slowStrikes++
      run.verdict = 'slow-strike'
      if (m.slowStrikes >= TIMING.slowStrikes) {
        this.remember('slow')
        run.verdict = 'slow'
      }
    } else m.slowStrikes = 0
  }

  private remember(why: NonNullable<LookMemory['why']>) {
    const m = this.d.memory ?? lookMemory
    m.broken = true
    m.why = why
  }

  private isHidden(): boolean {
    return this.d.hidden ? this.d.hidden() : typeof document !== 'undefined' && document.hidden
  }

  /**
   * 3D failed or came too late: the rest of this switch is the short crossfade. A failure to start is held against the device for
   * the session; coming too late, or the kept stage not being built yet, is not (a cold first fetch, a busy moment): only this
   * switch pays, the next one tries 3D again. Nothing is learned from a switch timed while the page was hidden.
   */
  private fallback(run: Run, why: NonNullable<LookMemory['why']>) {
    if (run.done || this.run !== run || this.state === 'crossfade') return
    if (this.isHidden()) run.sawHidden = true
    if (why !== 'late' && why !== 'not-ready' && !run.sawHidden) this.remember(why)
    const { clock, dom } = this.d
    run.fell = why === 'no-webgl' ? 'gl-fail' : why
    this.stop(run)
    run.stage?.dispose()
    run.stage = null
    dom.setMode('crossfade')
    this.state = 'crossfade'
    dom.crossfade(CROSSFADE_MS)
    run.timers.push(clock.setTimeout(() => this.finish(run), CROSSFADE_MS))
  }

  private reportSwitch(run: Run) {
    try {
      this.d.report?.({
        path: run.fell ? 'crossfade' : '3d',
        why: run.fell ?? run.verdict,
        ...(run.prepMs !== undefined ? { prepMs: run.prepMs } : {}),
        ...(run.firstMs !== undefined ? { firstMs: run.firstMs } : {}),
        ...(run.medianMs !== undefined ? { medianMs: run.medianMs } : {}),
      })
    } catch {}
  }

  private watchVisibility(cb: () => void): () => void {
    if (this.d.onVisibility) return this.d.onVisibility(cb)
    if (typeof document === 'undefined') return () => {}
    document.addEventListener('visibilitychange', cb)
    return () => document.removeEventListener('visibilitychange', cb)
  }

  private stop(run: Run) {
    run.offVisibility?.()
    run.offVisibility = null
    if (run.raf !== null) this.d.clock.cancelRaf(run.raf)
    run.raf = null
    for (const t of run.timers) this.d.clock.clearTimeout(t)
    run.timers = []
  }

  private finish(run: Run) {
    if (run.done) return
    run.done = true
    this.stop(run)
    this.judgeShort(run)
    this.reportSwitch(run)
    try {
      run.stage?.dispose()
    } catch (e) {
      // reported as an uncaught error (not thrown into whoever ended the switch, which may be a render): the layer must go regardless
      const report = (globalThis as { reportError?: (e: unknown) => void }).reportError
      if (report) report(e)
      else
        setTimeout(() => {
          throw e
        }, 0)
    } finally {
      run.stage = null
      this.d.dom.end()
      if (this.run === run) this.run = null
      this.state = 'idle'
    }
  }
}
