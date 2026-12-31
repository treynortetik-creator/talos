// The sheet's data: the newest page when it opens, newer items by polling `after_seq` every 2 s while it is open and the tab is showing
// (with the streaming text), and older items on request. Closing the sheet drops the state and stops the polling; an answer that comes
// back after that is ignored.
import { THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { useCallback, useEffect, useReducer, useRef } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { isPlainReason } from '../../lib/plainReason.ts'
import {
  curtainReducer,
  FIRST_PAGE,
  firstSeq,
  HOLE_RETRIES,
  hasHole,
  initialCurtain,
  lastSeq,
  OLDER_PAGE,
  TAIL_MS,
  TAIL_PAGE,
} from './logic.ts'
import { createTail } from './tail.ts'

const say = (e: unknown): string =>
  e instanceof Error && isPlainReason(e.message)
    ? e.message
    : 'Couldn’t load activity. Check your connection and reopen it.'

/** Whether the paged trace read works end to end: the bridge and the relay both list `thread-trace-page/1` (an older relay refuses the new request fields). */
export const useCurtainListed = (): boolean =>
  useTalos(
    (s) =>
      s.presence.features?.includes(THREAD_TRACE_PAGE_FEATURE) === true &&
      s.relayFeatures?.includes(THREAD_TRACE_PAGE_FEATURE) === true,
  )

export function useCurtain(threadId: string, open: boolean) {
  const client = useTalosClient()
  const [state, dispatch] = useReducer(curtainReducer, undefined, initialCurtain)
  const ref = useRef(state)
  ref.current = state
  const gen = useRef(0)

  const load = useCallback(async () => {
    const mine = ++gen.current
    dispatch({ type: 'reset' })
    try {
      if (!client.trace) throw new Error('Session activity is unavailable.')
      const p = await client.trace.page({ threadId, beforeSeq: 0, limit: FIRST_PAGE, live: true })
      if (!p || mine !== gen.current) return
      dispatch({ type: 'first', items: p.items, hasOlder: p.hasOlder, live: p.live })
    } catch (e) {
      if (mine === gen.current) dispatch({ type: 'failed', error: say(e) })
    }
  }, [client, threadId])

  // one poll: everything newer than the last item kept (a long gap takes a few pages), and the text still streaming
  const poll = useCallback(async () => {
    const mine = gen.current
    if (ref.current.phase !== 'ready') return
    try {
      let after = lastSeq(ref.current.items)
      for (let guard = 0; guard < 20; guard++) {
        if (!client.trace) throw new Error('Session activity is unavailable.')
        let p = await client.trace.page({ threadId, afterSeq: after, limit: TAIL_PAGE, live: true })
        // a page with a hole in it missed an item: ask again, so it is not skipped for good
        for (let again = 0; p && hasHole(after, p.items) && again < HOLE_RETRIES; again++) {
          if (mine !== gen.current) return
          p = await client.trace?.page({ threadId, afterSeq: after, limit: TAIL_PAGE, live: true })
        }
        if (!p || mine !== gen.current) return
        dispatch({ type: 'newer', items: p.items, live: p.live })
        if (!p.hasMore || p.items.length === 0) return
        after = p.nextSeq
      }
    } catch (e) {
      if (mine === gen.current) dispatch({ type: 'failed', error: say(e) })
    }
  }, [client, threadId])

  const older = useCallback(async () => {
    const s = ref.current
    if (!s.hasOlder || s.loadingOlder || s.items.length === 0) return
    const mine = gen.current
    dispatch({ type: 'olderStart' })
    try {
      if (!client.trace) throw new Error('Session activity is unavailable.')
      const p = await client.trace.page({ threadId, beforeSeq: firstSeq(s.items), limit: OLDER_PAGE })
      if (!p || mine !== gen.current) return
      dispatch({ type: 'older', items: p.items, hasOlder: p.hasOlder })
    } catch (e) {
      if (mine === gen.current) dispatch({ type: 'failed', error: say(e), older: true })
    }
  }, [client, threadId])

  useEffect(() => {
    if (!open) return
    void load()
    const tail = createTail({
      tick: poll,
      intervalMs: TAIL_MS,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      hidden: () => document.visibilityState === 'hidden',
      onVisibility: (cb) => {
        document.addEventListener('visibilitychange', cb)
        return () => document.removeEventListener('visibilitychange', cb)
      },
    })
    tail.start()
    return () => {
      gen.current += 1
      tail.stop()
    }
  }, [open, load, poll])

  return { state, retry: load, older }
}
