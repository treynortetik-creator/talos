// The 3D part of a switch, in its own lazy chunk (the only place three.js is imported). The WARM stage is built once, in idle
// time, and kept: the renderer, its compiled programs, the jar's geometry and its texture files. A switch asks it for a `Stage`
// (`begin`): the two ends' panels are drawn on the kept jar, `frame(phase, t)` puts the camera and the jar where the timeline says
// and draws once, and `dispose()` takes that switch's panels and canvas away again. The warm stage's own `dispose()` gives back
// every GPU object and the WebGL context (the page hid, the context was lost, Plain, sign-out). No loop of its own: the
// controller calls `frame`.
import { DirectionalLight, HemisphereLight, type Mesh, PerspectiveCamera, Scene, WebGLRenderer } from 'three'
import {
  arriveDistance,
  easeInOut,
  jarTransform,
  LIFT_SHARE,
  leaveDistance,
  lerpPose,
  poseOf,
  restDistance,
  restRect,
  TAN_HALF,
  turnDistance,
  type Viewport,
} from './framing.ts'
import { buildDecal, type Decal } from './idle/decal.ts'
import { figuresAt, poseAt } from './idle/timeline.ts'
import { BASE_TEXTURES, buildJar, type Jar } from './jarModel.ts'
import { FOV_DEG, SLOT_SPECS, type SlotSpec } from './jarSpec.ts'
import { NAME_FONT, nameOnlyDraw, type PanelDraw, rowsDraw, SMALL_TEXTURE } from './panelDraw.ts'
import type { Endpoint, IdleStage, Phase3D, Stage, WarmStage } from './types.ts'

export interface WarmOptions {
  viewport: Viewport
  /** the colour behind the jar */
  backdrop: string
  pixelRatio: number
  /** The GL context was lost (the system took it): the kept stage is of no use any more. */
  onLost(): void
  /**
   * Waited for before each slice of the build (making the renderer, the jar, each texture's upload, the shaders, the first draw),
   * so no one task holds the page for long, and the build stops between slices while the owner is busy (quiet.ts). A rejection
   * ends the build: what was made is thrown away and the rejection is passed on. None: every slice at once.
   */
  pace?: () => Promise<void>
  /** Ends the build at once, a slice in progress included (a release; the context lost while it is built). */
  signal?: AbortSignal
}

/** The most the shaders may take to build before the stage is given up (a context lost under them never answers). */
export const COMPILE_LIMIT_MS = 10_000

const aborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const go = () => reject(signal.reason ?? new Error('aborted'))
    if (signal.aborted) go()
    else signal.addEventListener('abort', go, { once: true })
  })

/**
 * The build's slices, in order, each after `pace`: each is its own task, never two in one. An abort ends it where it is, a slice
 * that is still running included (its own work, a fetch or a compile, finishes or not, unwaited).
 */
export async function inSlices(
  steps: Array<() => void | Promise<void>>,
  pace?: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const stop = signal ? aborted(signal) : null
  stop?.catch(() => {})
  const race = <T>(p: Promise<T>) => (stop ? Promise.race([p, stop]) : p)
  for (const step of steps) {
    if (signal?.aborted) await stop
    if (pace) await race(pace())
    if (signal?.aborted) await stop
    try {
      performance.mark('look:warm-slice')
    } catch {}
    await race(Promise.resolve(step()))
  }
}

/** `p`, or a rejection once `ms` have passed. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`${what} took longer than ${ms} ms`), { code: 'slow' })),
      ms,
    )
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}
/** One switch's own part. */
export interface StageOptions {
  from: Endpoint
  to: Endpoint
  /** names for the panels that show only a name, by slot index */
  names: Record<number, string>
  viewport: Viewport
  pixelRatio: number
}

/** The idle scene's own part: the screen it is drawn for. */
export interface IdleOptions {
  viewport: Viewport
  pixelRatio: number
}

let measureCtx: CanvasRenderingContext2D | null | undefined
function measureText(font: string, s: string): number {
  if (measureCtx === undefined) measureCtx = document.createElement('canvas').getContext('2d')
  if (!measureCtx) return s.length * 12
  measureCtx.font = font
  return measureCtx.measureText(s).width
}

const mark = (name: string, start: number) => {
  try {
    performance.measure(name, { start, end: performance.now() })
  } catch {}
}

/**
 * Draws the panels now: the screen being left and the one being arrived at as the page really laid them out (the fallback lays
 * recent messages out itself when the real screen could not be read), every other panel with a thread on it as its name only.
 * Times go to the performance timeline as look:layout-read-incoming and look:panels-drawn.
 */
/** A drawn panel's texture is the size it has on screen at rest, in device pixels: about one texel to one pixel. */
function restTexture(o: StageOptions, slot: number) {
  const r = restRect(SLOT_SPECS[slot] as SlotSpec, o.viewport)
  const pr = Math.min(o.pixelRatio, 2)
  return { w: Math.min(2048, Math.ceil(r.w * pr)), h: Math.min(2048, Math.ceil(r.h * pr)) }
}

/**
 * How long the new screen is given to settle before its layout is read for the panel. The route changes at once, but its content
 * (messages, the empty state) arrives a moment later; a panel read at the very start would show the loading state. The kept stage
 * makes the rest of the preparation so quick that this wait, not the build, is now what the read comes after. It is inside the
 * leave phase (500 ms) and the wait for the stage that follows it (300 ms).
 */
export const SETTLE_MS = 150

async function drawPanels(
  jar: Jar,
  o: StageOptions,
  from: number,
  to: number,
  same: boolean,
  check: () => void,
): Promise<PanelDraw> {
  await new Promise((r) => setTimeout(r, SETTLE_MS))
  check() // another switch (or the end of the stage) may have come meanwhile: then nothing is drawn on the jar
  const fallback = (e: Endpoint): PanelDraw => rowsDraw(e.title, e.rows ?? [], measureText)
  const readStart = performance.now()
  const incoming = o.to.read?.() ?? null
  mark('look:layout-read-incoming', readStart)
  if (!incoming) performance.mark('look:panel-fallback-layout')
  // icons turned into pictures finish decoding a moment after they are read; wait for them, but not for long
  let giveUp: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all([o.from.draw?.ready, incoming?.ready]),
    new Promise((r) => {
      giveUp = setTimeout(r, 200)
    }),
  ])
  clearTimeout(giveUp)
  check()
  const arriving = incoming ?? fallback(o.to)
  const outgoing = o.from.draw ?? fallback(o.from)
  // Each step is its own task, with the event loop given back between them: no single draw holds the page for long, and none runs
  // inside an animation frame (the stage is built while the old screen shrinks into its panel, which the compositor animates).
  let total = 0
  const step = async (work: () => void) => {
    check()
    const t = performance.now()
    work()
    total += performance.now() - t
    mark('look:panel-step', t)
    await yieldToMain()
  }
  await step(() => jar.setPanel(from, outgoing, restTexture(o, from), true))
  if (!same) await step(() => jar.setPanel(to, arriving, restTexture(o, to), true))
  // the names are drawn in the display face: make sure it is loaded (it usually is: the wordmark uses it), never waiting long
  await Promise.race([document.fonts?.load(NAME_FONT).catch(() => []), new Promise((r) => setTimeout(r, 120))])
  check()
  for (const [k, name] of Object.entries(o.names)) {
    const i = Number(k)
    if (i !== from && i !== to) await step(() => jar.setPanel(i, nameOnlyDraw(name), SMALL_TEXTURE))
  }
  try {
    performance.measure('look:panels-drawn', { start: performance.now() - total, end: performance.now() })
  } catch {}
  return arriving
}

/** Gives the event loop back for one task (not a timer: those can be held, and have a floor of a few ms). */
const yieldToMain = (): Promise<void> =>
  (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler?.yield?.() ??
  new Promise((resolve) => {
    const c = new MessageChannel()
    c.port1.onmessage = () => {
      c.port1.close()
      resolve()
    }
    c.port2.postMessage(0)
  })

const notReady = () => Object.assign(new Error('the kept stage is not available'), { code: 'not-ready' })
const superseded = () => Object.assign(new Error('another switch took the stage'), { code: 'not-ready' })

/** Builds the kept stage in slices (`inSlices`): renderer, jar and lights, each of its textures uploaded, its programs compiled, one draw. */
export async function createWarmStage(w: WarmOptions): Promise<WarmStage> {
  let vp = w.viewport
  let pixelRatio = Math.min(w.pixelRatio, 2)
  let renderer: WebGLRenderer | null = null
  let canvas: HTMLCanvasElement | null = null
  let lost = false
  let jar: Jar | null = null
  const scene = new Scene()
  const camera = new PerspectiveCamera(FOV_DEG, vp.w / vp.h, 0.02, 20)
  const gl = () => renderer as WebGLRenderer
  const built = () => jar as Jar
  try {
    await inSlices(
      [
        () => {
          renderer = new WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'default' })
          renderer.setPixelRatio(pixelRatio)
          renderer.setSize(vp.w, vp.h, false)
          renderer.setClearColor(w.backdrop, 1)
          canvas = renderer.domElement
          canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block'
          canvas.addEventListener('webglcontextlost', (e) => {
            e.preventDefault()
            lost = true
            w.onLost()
          })
        },
        async () => {
          // the texture files are fetched and decoded, then (after another wait for a quiet page) the jar is put together
          jar = await buildJar(
            {
              maxAnisotropy: gl().capabilities.getMaxAnisotropy(),
              maxTextureSize: gl().capabilities.maxTextureSize,
            },
            w.pace,
          )
          scene.add(jar.group)
          // the lights ride with the camera, as in the Blender scene: a warm key, a soft fill, a faint rim
          const key = new DirectionalLight(0xffeed1, 3.2)
          // 40 degrees up and 40 to the side of the camera, as scene_base.py's key sun: head-on, the black glaze turns silver
          key.position.set(-1.48, 1.93, 1.76)
          const fill = new DirectionalLight(0xf2e6d9, 0.9)
          fill.position.set(1.2, 0.2, 2)
          const rim = new DirectionalLight(0xffd9b3, 1.4)
          rim.position.set(0.2, 0.6, -2.5)
          camera.add(key, fill, rim, new HemisphereLight(0xffffff, 0x201510, 0.35))
          scene.add(camera)
          jar.prime() // every material in use (the drawn-panel one too), so the compile below covers them all
          camera.position.set(0, 0, 5)
          camera.lookAt(0, 0, 0)
        },
        // the uploads, one texture per slice (each a big image: together they were most of one long task)
        ...Array.from({ length: BASE_TEXTURES }, (_, i) => () => {
          const t = built().baseTextures[i]
          if (t) gl().initTexture(t)
        }),
        // the shaders: in parallel where the GPU allows (KHR_parallel_shader_compile), so the page is not held while they build.
        // Without it (Firefox, an older WebKit) compileAsync compiles at once and the link is first read at the draw below: no
        // worse than before, but then the compile is not a slice of its own.
        () => within(gl().compileAsync(scene, camera), COMPILE_LIMIT_MS, 'the shaders').then(() => {}),
        // one draw with everything ready, now, in idle time, never inside a switch
        () => {
          gl().render(scene, camera)
          built().resetPanels()
        },
      ],
      w.pace,
      w.signal,
    )
  } catch (e) {
    ;(jar as Jar | null)?.dispose()
    if (renderer) {
      ;(renderer as WebGLRenderer).dispose()
      ;(renderer as WebGLRenderer).forceContextLoss()
    }
    throw e
  }
  const r = gl()
  const j = built()
  const c = canvas as unknown as HTMLCanvasElement

  /** Which switch holds the jar: a newer `begin` takes it from an older one, whose later steps then stop. */
  let holder = 0
  let disposed = false
  let decal: Decal | null = null
  let preparing: Promise<void> | null = null
  /** Sizes the renderer and camera to a screen (only when it differs from what they have). */
  const fit = (viewport: Viewport, pixelRatioNow: number) => {
    const pr = Math.min(pixelRatioNow, 2)
    if (viewport.w === vp.w && viewport.h === vp.h && pr === pixelRatio) return
    vp = viewport
    pixelRatio = pr
    r.setPixelRatio(pr)
    r.setSize(vp.w, vp.h, false)
    camera.aspect = vp.w / vp.h
    camera.updateProjectionMatrix()
  }

  return {
    canvas: c,
    begin(o: StageOptions): Stage {
      if (disposed || lost) throw notReady()
      const mine = ++holder
      const check = () => {
        if (mine !== holder) throw superseded()
        if (disposed || lost) throw notReady()
      }
      j.resetPanels() // a switch that was cut short may have left its panels
      delete c.dataset.lookReady
      if (decal) decal.mesh.visible = false // the idle scene's patch is for the idle scene
      fit(o.viewport, o.pixelRatio)
      const a = o.from.slot
      const b = o.to.slot
      const same = a.index === b.index
      const sa = SLOT_SPECS[a.index] as SlotSpec
      const sb = SLOT_SPECS[b.index] as SlotSpec
      const pa = poseOf(sa, vp)
      const pb = poseOf(sb, vp)
      let arriving: PanelDraw | null = null

      function place(pose: typeof pa, distance: number) {
        const t = jarTransform(pose)
        j.group.rotation.set(t.rotationX, t.rotationY, 0)
        j.group.position.set(...t.position)
        camera.position.set(0, 0, distance)
        camera.lookAt(0, 0, 0)
      }
      // The arriving panel lifts off the jar as a flat copy of its own: it starts on the curved patch, and by the end of the lift it is
      // flat, facing the screen, exactly on the rectangle the live screen takes over at. The curved panel is taken off the jar.
      let quad: { mesh: Mesh; set(t: number): void } | null = null
      function ensureQuad() {
        if (quad) return
        place(pb, restDistance(sb, vp))
        if (same) j.setPanel(b.index, arriving as PanelDraw, restTexture(o, b.index), true)
        const r = restRect(sb, vp)
        const dist = restDistance(sb, vp)
        const depth = dist * 0.985 // a hair nearer than the jar, so nothing of it shows through
        const aspect = vp.w / vp.h
        quad = j.liftPanel(b.index, (u, v) => {
          const nx = ((r.x + u * r.w) / vp.w) * 2 - 1
          const ny = 1 - ((r.y + (1 - v) * r.h) / vp.h) * 2
          return [nx * depth * TAN_HALF * aspect, ny * depth * TAN_HALF, dist - depth]
        })
        scene.add(quad.mesh)
        j.hidePanel(b.index)
      }
      function arrive(t: number) {
        ensureQuad()
        if (!quad) return
        if (t <= LIFT_SHARE) {
          place(pb, restDistance(sb, vp))
          quad.set(easeInOut(t / LIFT_SHARE))
          quad.mesh.visible = true
        } else {
          quad.mesh.visible = false // the live screen is there now
          place(pb, arriveDistance(sb, vp, (t - LIFT_SHARE) / (1 - LIFT_SHARE)))
        }
      }
      let panelsDrawn = false
      function frame(phase: Phase3D, t: number) {
        if (mine !== holder || disposed || lost) return
        // the turn and the arrive need the panels: until they are drawn only the leave is shown
        if (phase !== 'leave' && !panelsDrawn) return
        if (phase === 'leave') place(pa, leaveDistance(sa, vp, t))
        else if (phase === 'arrive') arrive(t)
        else {
          const e = t * t * (3 - 2 * t)
          const pose = lerpPose(pa, pb, e, same)
          place(pose, turnDistance(pose.rest, t))
        }
        r.render(scene, camera)
      }
      // the jar is drawn at once, at its leave pose, with blank panels: the old screen shrinks over a jar, not a black void
      frame('leave', 0)
      const ready = (async () => {
        try {
          arriving = await drawPanels(j, o, a.index, b.index, same, check)
          // upload every drawn texture now, a few at a time, so the animation frames only draw
          for (const [i, tex] of j.textures().entries()) {
            r.initTexture(tex)
            if (i % 3 === 2) await yieldToMain()
            check()
          }
          panelsDrawn = true
          frame('leave', 0)
          c.dataset.lookReady = '1'
        } catch (e) {
          if (mine === holder) j.resetPanels()
          throw e
        }
      })()
      ready.catch(() => {}) // the controller listens; a switch nobody listens to must not raise an unhandled rejection
      return {
        canvas: c,
        frame,
        ready,
        dispose() {
          if (mine !== holder || disposed) return
          holder++ // nothing of this switch may draw any more
          c.remove()
          delete c.dataset.lookReady
          if (quad) scene.remove(quad.mesh)
          quad = null
          j.resetPanels()
        },
      }
    },
    prepareIdle(pace, signal) {
      if (disposed || lost) return Promise.reject(notReady())
      if (decal) return Promise.resolve()
      preparing ??= inSlices(
        [
          async () => {
            const d = await buildDecal(j.maps, j.maxAnisotropy)
            if (disposed || lost) {
              d.dispose()
              throw notReady()
            }
            decal = d
            j.group.add(d.mesh)
          },
          () => r.initTexture((decal as Decal).texture),
          async () => {
            // the decal's own program compiles here, in idle time, never at the first idle frame
            const d = decal as Decal
            d.mesh.visible = true
            try {
              await within(r.compileAsync(scene, camera), COMPILE_LIMIT_MS, 'the idle shaders')
            } finally {
              d.mesh.visible = false
            }
          },
        ],
        pace,
        signal,
      ).catch((e) => {
        if (decal) {
          j.group.remove(decal.mesh)
          decal.dispose()
          decal = null
        }
        throw e
      })
      const p = preparing
      p.catch(() => {
        if (preparing === p) preparing = null
      })
      return p
    },
    idle(o: IdleOptions): IdleStage {
      if (disposed || lost || !decal) throw notReady()
      const d = decal
      const mine = ++holder
      j.resetPanels()
      delete c.dataset.lookReady
      fit(o.viewport, o.pixelRatio)
      const full = pixelRatio
      d.mesh.visible = true
      d.update(0)
      const frame = (t: number) => {
        if (mine !== holder || disposed || lost) return
        const p = poseAt(t, vp)
        j.group.rotation.set(p.rotationX, p.rotationY, 0)
        j.group.position.set(...p.position)
        camera.position.set(0, 0, p.distance)
        camera.lookAt(0, 0, 0)
        d.update(figuresAt(t))
        r.render(scene, camera)
      }
      frame(0)
      return {
        canvas: c,
        frame,
        setQuality(pr) {
          if (mine !== holder) return
          pixelRatio = Math.max(1, Math.min(pr, full)) // a later `fit` at the device's own ratio then puts it back
          r.setPixelRatio(pixelRatio)
        },
        dispose() {
          if (mine !== holder || disposed) return
          holder++
          c.remove()
          d.mesh.visible = false
          pixelRatio = full
          r.setPixelRatio(full)
        },
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      holder++
      decal?.dispose()
      j.dispose()
      r.dispose()
      r.forceContextLoss()
      c.remove()
    },
  }
}
