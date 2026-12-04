import type { Rect, Viewport } from './framing.ts'
import type { PanelDraw, Row } from './panelDraw.ts'
import type { Slot } from './slots.ts'

export type Phase3D = 'leave' | 'turn' | 'arrive'

/** The kept 3D: renderer, programs, jar. Built once in idle time; a switch borrows it through `begin`. */
export interface WarmStage {
  canvas: HTMLCanvasElement
  /**
   * Starts a switch on the kept jar: the stage it returns can draw the jar at once (panels blank); its `ready` settles when the two
   * ends' panels are drawn and uploaded. Throws with `code: 'not-ready'` when the stage is gone.
   */
  begin(o: import('./stage.ts').StageOptions): Stage
  /**
   * Makes the idle scene's art ready on the kept jar (the atlas and clay patch fetched, the decal built, uploaded and compiled), in
   * short steps after `pace`. Safe to call again: it does nothing once done. A rejection leaves the stage as it was.
   */
  prepareIdle(pace?: () => Promise<void>, signal?: AbortSignal): Promise<void>
  /** The idle scene on the kept jar, drawn once at its first view. Throws with `code: 'not-ready'` unless `prepareIdle` has finished. */
  idle(o: import('./stage.ts').IdleOptions): IdleStage
  /** Gives back every GPU object and the context. */
  dispose(): void
}

/** The idle scene's 3D side: no loop of its own, the page side calls `frame` at about 24 a second. */
export interface IdleStage {
  canvas: HTMLCanvasElement
  /** Puts the camera, the jar and the figures where the timeline says at `t` seconds (see idle/timeline.ts) and draws once. */
  frame(t: number): void
  /** Lowers the render resolution (a share of the device's pixel ratio, at least 1) when frames cost too much. */
  setQuality(pixelRatio: number): void
  /** Ends the scene: the canvas leaves the page and the jar goes back as it was. The kept stage stays. */
  dispose(): void
}

/** One switch's 3D scene. */
export interface Stage {
  canvas: HTMLCanvasElement
  /** Puts the camera and jar where the timeline says (t is 0..1 within the phase) and draws once. */
  frame(phase: Phase3D, t: number): void
  /**
   * Settles when the panels are drawn and uploaded (absent: ready at once). Until then only the leave frames draw, over blank panels,
   * so the jar is on screen from the first moment. Rejects with `code: 'not-ready'` when another switch took the jar.
   */
  ready?: Promise<void>
  /** Ends this switch's part: its canvas leaves the page and its panels go. The kept stage stays. */
  dispose(): void
}

export interface Endpoint {
  /** thread id, or a screen name such as home */
  key: string
  title: string
  slot: Slot
  /** The screen's real layout, read before it changed (outgoing end only). */
  draw?: PanelDraw | null
  /** Reads the real screen's layout when asked (incoming end: the new route is rendered by then). */
  read?: () => PanelDraw | null
  /** The recent messages of the thread, for a panel whose real screen could not be read. */
  rows?: Row[]
}

export type Mode = 'amphora' | 'crossfade'

/** The page side of a switch: the layer over the app, the old view's picture, the real view's animation. */
export interface Dom {
  begin(mode: Mode): void
  setMode(mode: Mode): void
  /** The old view shrinks into `rect` over `ms` (on the compositor, so it keeps moving while the main thread builds the jar). */
  leave(rect: Rect, ms: number): void
  /** The canvas goes under the old view. */
  attachStage(canvas: HTMLCanvasElement): void
  /** The old picture is no longer needed. */
  hideOutgoing(): void
  /** The arriving panel starts to lift off the jar (the arrive lasts `ms`): the view's header title starts its zoom into place. */
  lift(ms: number): void
  /** The real new view takes over at `rect` (where the flat panel now is) and grows from there to the whole screen, with a small overshoot. */
  arrive(rect: Rect, ms: number): void
  crossfade(ms: number): void
  end(): void
}

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  raf(cb: (t: number) => void): unknown
  cancelRaf(h: unknown): void
}

export type { Rect, Viewport }
