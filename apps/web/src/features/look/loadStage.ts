// The only door to the Amphora chunk (engine.ts and everything behind it, three.js included): its own file in the build,
// fetched by `loadEngine` and nowhere else. Also the keeper of the warm stage (renderer, programs, jar), which is built once in idle
// time and kept between switches; it is released when the page hides, the GL context is lost, the look is Plain or the screen goes.
import type { Plan } from './controller.ts'
import type { Viewport } from './framing.ts'
import { lookMemory, MAX_LOSSES } from './memory.ts'
import { QuietWatch } from './quiet.ts'
import type { IdleStage, Stage, WarmStage } from './types.ts'

/** Near-black, as in the approved clip. (The app's own dark background, #141110, is a visible step lighter on a screen.) */
export const BACKDROP = '#0b0b0c'

type Engine = typeof import('./engine.ts')
let chunk: Promise<Engine> | null = null
let ready: Engine | null = null

export function loadEngine(): Promise<Engine> {
  chunk ??= import('./engine.ts').then((e) => {
    ready = e
    // the page's own proof that a switch can use the chunk now (arrived over the network is not enough: it must also be run);
    // test/look/look.spec.ts waits for it
    try {
      performance.mark('look:engine-ready')
    } catch {}
    return e
  })
  // a failed fetch is not remembered: the next switch tries again (that one is plain)
  chunk.catch(() => {
    chunk = null
  })
  return chunk
}

/** The chunk if it has already arrived; a switch never waits for it. */
export const engineNow = (): Engine | null => ready

let warm: WarmStage | null = null
let warming: Promise<void> | null = null
/** Bumped by every release: a build that finishes after one was asked to go is thrown away. */
let epoch = 0
let warmMs = -1
/** Stops the build in progress where it waits between its slices (a release). */
let stopBuild: AbortController | null = null
let quiet: QuietWatch | null = null
/** The page's own activity watch: each slice of the build waits until nobody is scrolling, typing or reading a reply as it streams. */
function quietWatch(): QuietWatch {
  quiet ??= new QuietWatch({
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    idle: (fn) => whenIdle(fn, 50),
    doc: typeof document === 'undefined' ? null : document,
  })
  return quiet
}

/** How many hold or wait on the page's activity listeners now (0 once no build is waiting; for tests). */
export const quietListening = (): number => quiet?.listening() ?? 0
/** Whether the kept stage is built and usable now. */
export const stageReady = (): boolean => warm !== null
/** How long the last build of the kept stage took, in ms, its waits for a quiet page included (-1: none yet). */
export const lastWarmMs = (): number => warmMs

const notReady = () => Object.assign(new Error('the kept stage is not built yet'), { code: 'not-ready' })

/** Builds the kept stage if it is not there (or on its way). Never throws: a device that cannot make one is remembered as such. */
export function warmStage(): Promise<void> {
  if (warm || lookMemory.broken) return Promise.resolve()
  if (warming) return warming
  const mine = epoch
  warming = (async () => {
    const start = performance.now()
    let engine: Awaited<ReturnType<typeof loadEngine>>
    try {
      engine = await loadEngine()
    } catch {
      return // the chunk did not arrive: the next switch asks again
    }
    if (mine !== epoch) return // released while the chunk came
    let w: WarmStage | null = null
    let lostEarly = false
    const stop = new AbortController()
    stopBuild = stop
    const watch = quietWatch()
    const release = watch.hold()
    try {
      w = await engine.createWarmStage({
        pace: () => watch.wait(stop.signal),
        signal: stop.signal,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        backdrop: BACKDROP,
        pixelRatio: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1,
        onLost: () => {
          // the context can go before `createWarmStage` has returned (while the jar is being built): then there is no `w` yet
          if (!w) {
            lostEarly = true
            stop.abort(Object.assign(new Error('the context was lost while the stage was built'), { code: 'lost' }))
          } else if (warm === w) {
            releaseStage()
            afterLoss()
          }
        },
      })
      if (mine !== epoch) return w.dispose()
      if (lostEarly) {
        w.dispose() // lost before it was kept
        afterLoss()
        return
      }
      warm = w
      warmMs = performance.now() - start
      try {
        performance.measure('look:warm-stage', { start, end: performance.now() })
      } catch {}
    } catch (e) {
      if (lostEarly) {
        if (mine === epoch) afterLoss() // the context went while it was built: a loss (counted, rebuilt), not a device without 3D
        return
      }
      // a context (or texture) that could not be made is held against the device; so is one too slow to build its shaders
      if (mine === epoch) {
        lookMemory.broken = true
        lookMemory.why = (e as { code?: unknown } | null)?.code === 'slow' ? 'slow' : 'no-webgl'
      }
    } finally {
      release()
      if (stopBuild === stop) stopBuild = null
      if (mine === epoch) warming = null
    }
  })()
  return warming
}

/** A context was lost: build again in the next idle slot, but only so often (each build is shaders and uploads, and a phone that
 *  keeps losing it would be rebuilding for the whole session). The loss that reaches the cap ends 3D until the page is reloaded. */
function afterLoss(): void {
  lookMemory.losses++
  if (lookMemory.losses >= MAX_LOSSES) {
    lookMemory.broken = true
    lookMemory.why = 'gl-lost'
    return
  }
  rebuildSoon()
}

/** After a lost context: the next idle slot builds the stage again (a page that is hidden builds it when it is shown). */
function rebuildSoon(): void {
  if (typeof document !== 'undefined' && document.hidden) return
  whenIdle(() => void warmStage(), 500)
}

const gone = new Set<() => void>()
/** `fn` runs whenever the kept stage is given back (the page hid, the context was lost, Plain): whatever stands on it must end. */
export function onStageGone(fn: () => void): () => void {
  gone.add(fn)
  return () => void gone.delete(fn)
}

/** Gives back the kept stage's GPU objects and context, and stops a build in progress. The next idle slot builds it again. */
export function releaseStage(): void {
  epoch++
  for (const f of [...gone]) f()
  stopBuild?.abort(Object.assign(new Error('the build was released'), { code: 'released' }))
  stopBuild = null
  warming = null
  const w = warm
  warm = null
  w?.dispose()
}

/** The switch's own stage, on the kept one. A switch that starts before the kept stage is built is a plain one: it starts the build and says so. */
export async function loadStage(plan: Plan, vp: Viewport): Promise<Stage> {
  const start = performance.now()
  if (!warm) {
    void warmStage()
    throw notReady()
  }
  const stage = warm.begin({
    from: plan.from,
    to: plan.to,
    names: plan.names ?? {},
    viewport: vp,
    pixelRatio: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1,
  })
  stage.ready?.then(
    () => {
      try {
        performance.measure('look:stage-ready', { start, end: performance.now() })
      } catch {}
    },
    () => {},
  )
  return stage
}

/** Runs `run` when the page is idle: requestIdleCallback where there is one (Safari has none), else a timer. Returns the cancel. */
export function whenIdle(run: () => void, timerMs: number): () => void {
  const g = globalThis as {
    requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number
    cancelIdleCallback?: (h: number) => void
  }
  if (typeof g.requestIdleCallback === 'function') {
    const h = g.requestIdleCallback(run, { timeout: 5000 })
    return () => g.cancelIdleCallback?.(h)
  }
  const h = setTimeout(run, timerMs)
  return () => clearTimeout(h)
}

/**
 * Once the page has painted and gone quiet: fetches the chunk and the texture files it will ask for, then, in a second idle slot,
 * builds the kept stage, so a first switch finds everything ready.
 */
export function prefetchEngine(): () => void {
  let cancelled = false
  let cancel2 = () => {}
  const cancel1 = whenIdle(() => {
    void loadEngine()
      .then((e) => e.prefetchTextures())
      .then(() => {
        if (!cancelled) cancel2 = whenIdle(() => void warmStage(), 500)
      })
      .catch(() => {})
  }, 3000)
  return () => {
    cancelled = true
    cancel1()
    cancel2()
  }
}

let idlePrep: Promise<boolean> | null = null
/**
 * Makes the idle scene ready: the kept stage (built, paced by owner input, if it is cold), then the scene's own art in short
 * steps after the same wait. Resolves true when the scene can be put up; false when this device has no 3D. Never throws. A call
 * while one is under way shares it.
 */
export function prepareIdleStage(): Promise<boolean> {
  if (idlePrep) return idlePrep
  const mine = epoch
  const p = (async () => {
    try {
      await warmStage()
      if (!warm || mine !== epoch) return false
      const w = warm
      const stop = new AbortController()
      stopBuild = stop
      const watch = quietWatch()
      const release = watch.hold()
      try {
        await w.prepareIdle(() => watch.wait(stop.signal), stop.signal)
      } finally {
        release()
        if (stopBuild === stop) stopBuild = null
      }
      return warm === w && mine === epoch
    } catch (e) {
      // shaders too slow to build are held against the device, as the kept stage's own are: not retried every three minutes
      if (mine === epoch && (e as { code?: unknown } | null)?.code === 'slow') {
        lookMemory.broken = true
        lookMemory.why = 'slow'
      }
      return false
    }
  })()
  idlePrep = p
  void p.finally(() => {
    if (idlePrep === p) idlePrep = null
  })
  return p
}

/** The idle scene on the kept jar, or null when the stage is not there or its art was not prepared. */
export function idleStageNow(vp: Viewport): IdleStage | null {
  if (!warm) return null
  try {
    return warm.idle({ viewport: vp, pixelRatio: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1 })
  } catch {
    return null
  }
}
