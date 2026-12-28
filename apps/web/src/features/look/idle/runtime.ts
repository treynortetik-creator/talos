// The idle scene's wiring, with everything it touches passed in (the page, the store, the 3D stage): the director's rules, the
// owner-input listeners, the wake triggers (navigation, a dialog opening, a new message id in the open thread, a new card id
// anywhere, the page hiding), the layer and the frame loop. `IdleAmphora.tsx` is the React face of this and nothing else.
import type { Look } from '../lookPref.ts'
import type { View } from '../plan.ts'
import type { IdleStage } from '../types.ts'
import { setCovered } from './cover.ts'
import { type Cover, IdleDirector, type IdleState } from './director.ts'
import { deliverFirstKey } from './firstKey.ts'
import { type IdsState, NewIdWatch } from './ids.ts'
import { isPress, watchOwnerInput } from './input.ts'
import { createIdleLayer } from './layer.ts'
import { FramePacer } from './pace.ts'
import { APPROACH_START_S, landingRect, STILL_S, TURNS_S } from './timeline.ts'

export interface IdleStore {
  getState(): IdsState & { threads: ReadonlyArray<{ id: string }> }
  subscribe(listener: () => void): () => void
}

/** A test fills this in (set before the page loads) to read what the scene did; production leaves it unset. */
export interface Probe {
  state?: IdleState
  /** frames the 3D side has drawn */
  frames?: number
  /** the scene time (seconds) of the last draw */
  t?: number
  /** the JS cost of each draw, ms (the last 240) */
  costs?: number[]
}

export interface IdleDeps {
  win: Window
  doc: Document
  store: IdleStore
  view(): View
  look(): Look
  reducedMotion(): boolean
  /** Whether the 3D side is known to be unusable on this device. */
  broken(): boolean
  prepare(): Promise<boolean>
  stage(vp: { w: number; h: number }): IdleStage | null
  /** The kept stage was given back (the page hid, the context was lost, Plain). Returns the cancel. */
  onGone(fn: () => void): () => void
  root(): HTMLElement | null
  backdrop: string
  delayMs: number
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (h: unknown) => void
  raf?: (cb: (t: number) => void) => number
  cancelRaf?: (h: number) => void
  /** Test hook: draw the scene frozen at this many seconds in and run no frames. */
  frozenAt?: number
  probe?: Probe | undefined
}

export interface IdleRuntime {
  /** The route changed: start over for the new place. */
  navigate(): void
  /** What is allowed may have changed (the look, reduced motion): look again. */
  sync(): void
  state(): IdleState
  dispose(): void
}

const DIALOG = '[role="dialog"],[role="alertdialog"]'

/**
 * After a press that only dismissed the scene, the rest of that press (its mouse-down, touch, mouse-up, touch-end and click) must not
 * reach the page: nothing seen was tapped, and a held press must not click a hidden control when it is let go. The guard ends with
 * that press's own click, its cancel (a scroll took the touch), or the next press (a new gesture, which then works as usual); a
 * fallback ends it after 2 s in case none of those ever comes.
 */
export function swallowTap(doc: Document, fallbackMs = 2000): void {
  const swallowed = ['pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click'] as const
  const stop = (e: Event) => {
    e.stopImmediatePropagation()
    e.preventDefault()
    if (e.type === 'click') off()
  }
  const ends = () => off() // pointercancel, and the next pointerdown, which is let through
  const off = () => {
    for (const t of swallowed) doc.removeEventListener(t, stop, { capture: true })
    doc.removeEventListener('pointercancel', ends, { capture: true })
    doc.removeEventListener('pointerdown', ends, { capture: true })
    clearTimeout(timer)
  }
  for (const t of swallowed) doc.addEventListener(t, stop, { capture: true, passive: false })
  doc.addEventListener('pointercancel', ends, { capture: true })
  doc.addEventListener('pointerdown', ends, { capture: true })
  const timer = setTimeout(off, fallbackMs)
}

export function startIdle(d: IdleDeps): IdleRuntime {
  const now = d.now ?? (() => performance.now())
  const ids = new NewIdWatch()
  const probe = d.probe
  const thread = (): string | null => {
    const v = d.view()
    return v.kind === 'thread' ? v.id : null
  }
  const viewport = () => ({ w: d.win.innerWidth, h: d.win.innerHeight })
  const dialogOpen = () => d.doc.querySelector(DIALOG) !== null

  const director: IdleDirector = new IdleDirector({
    now,
    setTimeout: d.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: d.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
    delayMs: d.delayMs,
    allowed: () => {
      const k = d.view().kind
      return d.look() === 'amphora' && !d.reducedMotion() && !d.doc.hidden && !d.broken() && k === 'thread'
    },
    // looked at again right before covering, after any late loads: news the watch has not told us of yet, a dialog, a thread not loaded
    blocked: () => {
      if (ids.scan(d.store.getState())) return true
      if (dialogOpen()) return true
      const th = thread()
      return th !== null && !d.store.getState().threads.some((t) => t.id === th)
    },
    prepare: () => d.prepare(),
    cover: () => cover(),
    onState: (s) => {
      if (probe) probe.state = s
      if (s === 'waiting') ids.reset(thread(), d.store.getState())
    },
  })

  function cover(): Cover | null {
    const vp = viewport()
    const stage = d.stage(vp)
    if (!stage) return null
    const th = thread()
    if (th) setCovered(th) // before the layer shows: a read receipt must never run behind it
    const layer = createIdleLayer(d.doc, d.root(), vp, d.backdrop)
    layer.attach(stage.canvas)
    layer.layer.dataset.idleReady = '1'
    const frozen = d.frozenAt !== undefined
    layer.play(landingRect(vp), vp, frozen)
    const raf = d.raf ?? ((cb) => requestAnimationFrame(cb))
    const cancelRaf = d.cancelRaf ?? ((h) => cancelAnimationFrame(h))
    let t0 = performance.now()
    let until = STILL_S
    let front = true
    let stoppedAt: number | null = null
    const pacer = new FramePacer()
    let handle: number | null = null
    let starter: ReturnType<typeof setTimeout> | null = null
    let ended = false
    const draw = (t: number) => {
      const c0 = performance.now()
      stage.frame(t)
      const cost = performance.now() - c0
      if (probe) {
        probe.frames = (probe.frames ?? 0) + 1
        probe.t = t
        const costs = probe.costs ?? []
        costs.push(cost)
        if (costs.length > 240) costs.shift()
        probe.costs = costs
      }
      const lower = pacer.drawn(cost)
      if (lower) stage.setQuality((typeof devicePixelRatio === 'number' ? devicePixelRatio : 1) * lower.quality)
    }
    const stop = () => {
      if (handle !== null) cancelRaf(handle)
      handle = null
      stoppedAt = performance.now()
    }
    const tick = (ts: number) => {
      if (ended) return
      const t = (ts - t0) / 1000
      if (t >= until) {
        draw(until)
        return stop()
      }
      handle = raf(tick)
      if (pacer.shouldDraw(ts)) draw(t)
    }
    // the window is not in front: the scene stands where it is, and goes on from there (for another four turns if those were over)
    const away = () => {
      front = false
      if (handle !== null) stop()
    }
    const back = () => {
      front = true
      if (stoppedAt === null) return
      const now = performance.now()
      if ((stoppedAt - t0) / 1000 >= until) until += TURNS_S
      t0 += now - stoppedAt
      stoppedAt = null
      handle = raf(tick)
    }
    d.win.addEventListener('blur', away)
    d.win.addEventListener('focus', back)
    if (frozen) draw(d.frozenAt as number)
    // no frame is drawn while the picture shrinks and fades (the compositor does that): the loop starts when the camera starts to move
    else
      starter = setTimeout(() => {
        starter = null
        if (ended) return
        if (front) handle = raf(tick)
        else stop()
      }, APPROACH_START_S * 1000)
    return {
      end() {
        if (ended) return
        ended = true
        d.win.removeEventListener('blur', away)
        d.win.removeEventListener('focus', back)
        if (starter !== null) clearTimeout(starter)
        if (handle !== null) cancelRaf(handle)
        layer.remove()
        stage.dispose()
        setCovered(null) // after the layer has gone: Timeline re-checks what the scene hid
      },
    }
  }

  const onInput = (e: Event) => {
    if (director.state === 'covered') {
      if (e.type === 'keydown') {
        if (thread()) deliverFirstKey(d.doc, e as KeyboardEvent)
      } else if (isPress(e)) {
        e.stopImmediatePropagation()
        swallowTap(d.doc)
      }
    }
    director.input()
  }
  const offInput = watchOwnerInput(d.win, onInput)
  const sync = () => director.sync()
  d.doc.addEventListener('visibilitychange', sync)
  const mq = d.win.matchMedia?.('(prefers-reduced-motion: reduce)')
  mq?.addEventListener?.('change', sync)

  const offStore = d.store.subscribe(() => {
    if (director.state === 'off') return
    if (ids.scan(d.store.getState())) director.wake()
  })
  let mo: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof Element && (n.matches(DIALOG) || n.querySelector(DIALOG))) return director.wake()
    })
    mo.observe(d.doc.body, { childList: true })
  }
  const offGone = d.onGone(() => {
    if (director.state === 'covered' || director.state === 'preparing') director.wake()
  })

  const rt: IdleRuntime = {
    navigate() {
      ids.reset(thread(), d.store.getState())
      director.wake()
      director.sync()
    },
    sync,
    state: () => director.state,
    dispose() {
      director.dispose()
      offInput()
      d.doc.removeEventListener('visibilitychange', sync)
      mq?.removeEventListener?.('change', sync)
      offStore()
      mo?.disconnect()
      offGone()
    },
  }
  if (probe) probe.state = director.state
  director.sync() // starts counting if the scene may play here
  return rt
}
