// Mounted once in the app shell, beside LookTransition. After three minutes without owner input on Home or an open thread, the
// view shrinks onto the jar's gift patch, the two painted figures pass a cup, and the camera pulls back for a slow turn; the first
// input takes it away. The rules are in director.ts, the wiring in runtime.ts; this only gives them the page's live pieces.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation } from 'react-router'
import { useTalosClient } from '../../../lib/client.ts'
import { BACKDROP, idleStageNow, loadEngine, onStageGone, prepareIdleStage } from '../loadStage.ts'
import { useLook } from '../lookPref.ts'
import { lookMemory } from '../memory.ts'
import { type View, viewOf } from '../plan.ts'
import { IDLE_DELAY_MS } from './director.ts'
import { type IdleRuntime, startIdle } from './runtime.ts'

export function IdleAmphora() {
  const loc = useLocation()
  const look = useLook()
  const client = useTalosClient()
  const store = client.store
  const state = store.getState()
  const view: View = viewOf(loc.pathname, (id) => state.cards.find((c) => c.id === id)?.thread_id ?? null)
  const viewRef = useRef(view)
  viewRef.current = view
  const lookRef = useRef(look)
  lookRef.current = look
  const rt = useRef<IdleRuntime | null>(null)

  useEffect(() => {
    const rtn = startIdle({
      win: window,
      doc: document,
      store,
      view: () => viewRef.current,
      look: () => lookRef.current,
      reducedMotion: () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
      broken: () => lookMemory.broken,
      prepare: async () => {
        try {
          await loadEngine()
        } catch {
          return false
        }
        return prepareIdleStage()
      },
      stage: (vp) => idleStageNow(vp),
      onGone: onStageGone,
      root: () => document.querySelector<HTMLElement>('.app-root'),
      backdrop: BACKDROP,
      delayMs: IDLE_DELAY_MS,
    })
    rt.current = rtn
    return () => {
      rtn.dispose()
      rt.current = null
    }
  }, [store])

  // a new place is a new countdown; the route is the thread or Home itself, so this reads the same for a card link
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per navigation
  useLayoutEffect(() => {
    rt.current?.navigate()
  }, [loc.key])
  // Plain on, or off again: the next look at what is allowed
  // biome-ignore lint/correctness/useExhaustiveDependencies: `look` is the trigger; the runtime reads it from the ref
  useEffect(() => {
    rt.current?.sync()
  }, [look])
  return null
}
