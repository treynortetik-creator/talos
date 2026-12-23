// Mounted once in the app shell. Watches where the owner goes; when an in-app tap lands on a thread, takes a picture of the
// view being left (before the page changes: during this render the page still shows it) and hands the switch to the
// controller. Navigation is never delayed: the new route is current at once; the layer is only a picture over it.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'
import { useTalosClient } from '../../lib/client.ts'
import type { Plan, TransitionController } from './controller.ts'
import { startCrossfade } from './crossfade.ts'
import { applyUrlFlag, type LookLine, recordLookLine } from './debug.ts'
import { endHeaderZoom } from './headerZoom.ts'
import {
  BACKDROP,
  engineNow,
  lastWarmMs,
  loadEngine,
  loadStage,
  prefetchEngine,
  releaseStage,
  stageReady,
  warmStage,
  whenIdle,
} from './loadStage.ts'
import { useLook } from './lookPref.ts'
import { explainSwitch, type PlanInput, planSwitch, type View, viewOf } from './plan.ts'
import { captureSnapshot, type Snapshot } from './snapshot.ts'
import type { Clock, Dom } from './types.ts'

const realClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  raf: (cb) => requestAnimationFrame(cb),
  cancelRaf: (h) => cancelAnimationFrame(h as number),
}
/** After a switch cut short, a thread chosen within this time is shown at once too: somebody is going through the list. */
const QUICK_MS = 700
// a crossfade needs no panel, so no slot: it is only ever read by the 3D scene
const NO_SLOT = { index: 0, id: '', band: 0, angleIndex: 0, angleDeg: 0 }
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const viewport = () => ({ w: window.innerWidth, h: window.innerHeight })
const appRoot = () => document.querySelector<HTMLElement>('.app-root')

export function LookTransition() {
  const loc = useLocation()
  const navType = useNavigationType()
  const look = useLook()
  // read when needed, never subscribed to: a message arriving must not re-run this
  const store = useTalosClient().store
  // the committed place, and the switch worked out during the render that is about to commit
  const committed = useRef<{ key: string; view: View } | null>(null)
  const pending = useRef<{ key: string; plan: Plan | null; snapshot: Snapshot | null; note: LookLine | null } | null>(
    null,
  )
  const current = useRef<Dom | null>(null)
  const fade = useRef<{ end(): void } | null>(null)
  const controller = useRef<TransitionController | null>(null)
  /** when a switch was last cut short, or a thread shown at once because of it */
  const cutAt = useRef(Number.NEGATIVE_INFINITY)
  /** one stable face for the controller; each switch puts its own layer behind it */
  const face = useRef<Dom>({
    begin: (m) => current.current?.begin(m),
    setMode: (m) => current.current?.setMode(m),
    leave: (r, ms) => current.current?.leave(r, ms),
    attachStage: (c) => current.current?.attachStage(c),
    hideOutgoing: () => current.current?.hideOutgoing(),
    lift: (ms) => current.current?.lift(ms),
    arrive: (r, ms) => current.current?.arrive(r, ms),
    crossfade: (ms) => current.current?.crossfade(ms),
    end: () => {
      current.current?.end()
      current.current = null
    },
  })

  const state = store.getState()
  const agent = state.config?.agent.name ?? 'Talos'
  const view = viewOf(loc.pathname, (id) => state.cards.find((c) => c.id === id)?.thread_id ?? null)
  const titleOf = (v: View) =>
    v.kind === 'thread' ? (state.threads.find((t) => t.id === v.id)?.name ?? v.id) : 'Threads'

  // Render phase on purpose: the page still shows the view being left, and this is the last moment it does.
  if (committed.current && committed.current.key !== loc.key && pending.current?.key !== loc.key) {
    const engine = engineNow()
    // a switch still running ends first, whatever the new page is, so the picture is of the real view
    const during = controller.current?.busy || performance.now() - cutAt.current < QUICK_MS
    controller.current?.finishNow()
    fade.current?.end()
    fade.current = null
    endHeaderZoom() // the old title back in place before the picture is taken
    const input: PlanInput = {
      look,
      reducedMotion: reduced(),
      navType,
      from: committed.current.view,
      to: view,
      toPath: loc.pathname,
      titleOf,
      slotOf: (key) => engine?.slotFor(key) ?? NO_SLOT,
    }
    const planned = planSwitch(input)
    // another thread chosen while the jar was turning: it is shown at once, not after a second turn
    const quick = during && planned?.mode === 'amphora'
    if (quick) cutAt.current = performance.now()
    const plan = quick ? null : planned
    const why = quick ? ({ path: 'none', why: 'quick' } as const) : explainSwitch(input)
    // the 3D chunk is fetched when the page is idle; a switch that comes before it has arrived is a plain one
    // (the short crossfade needs no chunk)
    const needsEngine = plan?.mode === 'amphora'
    if (needsEngine && !engine) void loadEngine().catch(() => {})
    let snapshot: Snapshot | null = null
    if (plan && (engine || !needsEngine)) {
      const root = appRoot()
      if (root) snapshot = captureSnapshot(root)
      if (plan?.mode === 'amphora' && engine && root) engine.describePanels(plan, root, viewport(), state, agent)
    }
    // the debug line for a switch that is not the 3D one (the 3D one is reported by the controller when it ends)
    const note: LookLine | null =
      needsEngine && !engine
        ? { path: 'none', why: 'chunk-not-ready' }
        : why.path === '3d'
          ? null
          : { path: why.path, why: why.why }
    pending.current = { key: loc.key, plan: snapshot ? plan : null, snapshot, note }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per navigation; `view` is read for the next one
  useLayoutEffect(() => {
    const p = pending.current
    if (committed.current === null) {
      applyUrlFlag(location.search) // `?lookdebug=1` turns the debug line on for this device
      recordLookLine({ path: 'none', why: 'first-load' })
    }
    committed.current = { key: loc.key, view }
    if (p && p.key === loc.key && p.note) recordLookLine(p.note)
    if (!p || p.key !== loc.key || !p.plan || !p.snapshot) return
    pending.current = null
    if (p.plan.mode === 'crossfade') {
      fade.current = startCrossfade(document, p.snapshot, viewport(), p.plan.to.title, reduced() ? null : appRoot())
      return
    }
    const engine = engineNow()
    if (!engine) return recordLookLine({ path: 'none', why: 'chunk-not-ready' })
    controller.current ??= new engine.TransitionController({
      clock: realClock,
      viewport,
      loadStage,
      stageReady,
      warm: () => void whenIdle(() => void warmStage(), 200),
      report: (r) => recordLookLine({ ...r, warmMs: lastWarmMs() }),
      dom: face.current,
    })
    current.current = engine.createDom({
      doc: document,
      snapshot: p.snapshot,
      view: appRoot,
      viewport,
      backdrop: () => BACKDROP,
      title: p.plan.to.title,
      onTap: () => {
        cutAt.current = performance.now()
        controller.current?.finishNow()
      },
    })
    controller.current.start(p.plan)
  }, [loc.key])

  // The kept 3D stage: built in idle time while the look is Amphora, released when it is not, when the page hides (its GPU memory
  // goes back to the phone) and when this screen goes; the next idle slot builds it again.
  useEffect(() => {
    if (look !== 'amphora' || reduced()) {
      controller.current?.finishNow() // a switch under way must not be left on a blank backdrop
      releaseStage()
      return undefined
    }
    const stopPrefetch = prefetchEngine()
    let stopWarm = () => {}
    const onVisibility = () => {
      stopWarm()
      if (document.hidden) {
        controller.current?.finishNow()
        releaseStage()
      } else stopWarm = whenIdle(() => void warmStage(), 500)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stopPrefetch()
      stopWarm()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [look])
  useEffect(
    () => () => {
      controller.current?.finishNow()
      fade.current?.end()
      endHeaderZoom()
      releaseStage()
    },
    [],
  )
  return null
}
