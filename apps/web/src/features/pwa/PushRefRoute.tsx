import { ThreadId } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { createHttp, HttpError } from '../../lib/http.ts'
import { Button } from '../../ui/index.ts'
import { onAppFront } from '../auth/reread.ts'

/** The waits between asks; the last one repeats. */
const AGAIN_MS = [2000, 5000, 15_000]
/** A request on a half-dead network can hang: after this long it is dropped and counts as "could not ask". */
const ASK_WAIT_MS = 15_000
/** The owner gets a way out after this long, even while the first request is still out. */
const TROUBLE_MS = 5000

/** The relay's own "no": it does not know this reference (404), or the reference is not one (400). Asking again is no use. */
const isNo = (e: unknown) => e instanceof HttpError && (e.status === 404 || e.status === 400)

/**
 * `/open/<ref>`: where an iPhone notification for a named thread lands. Apple only ever saw the opaque reference; the
 * signed-in app asks the relay what it means, then goes there. Another Mac will not know the reference:
 * show its thread list without opening its default chat.
 * A relay that could not be asked says nothing about the reference (no signal, a restart), and the notification is already
 * used up: the screen stays and asks again.
 */
export function PushRefRoute() {
  const { ref = '' } = useParams()
  const { pathname } = useLocation()
  /**
   * A new tap on the same notification starts over, also when the way out was taken and this page is only still up. The router may
   * not tell: such a tap adds a history entry with no key (main.tsx), so its location looks the same as the first tap's.
   */
  const [tap, setTap] = useState(0)
  useEffect(() => {
    const again = () => {
      if (window.location.pathname === pathname) setTap((n) => n + 1)
    }
    window.addEventListener('popstate', again)
    return () => window.removeEventListener('popstate', again)
  }, [pathname])
  return <OpenRef key={`${tap} ${ref}`} pushRef={ref} />
}

function OpenRef({ pushRef }: { pushRef: string }) {
  const nav = useNavigate()
  const [trouble, setTrouble] = useState(false)
  /** The way out was taken: nothing is asked any more, so the page does not say it keeps trying. The button stays. */
  const [left, setLeft] = useState(false)
  /** Ends the asking. The way out calls it itself: this page stays up until the thread list's code has loaded. */
  const stop = useRef(() => {})

  useEffect(() => {
    const http = createHttp()
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let current: AbortController | null = null
    /** Drops the request that is out and the wait for the next one. */
    const drop = () => {
      clearTimeout(timer)
      current?.abort()
      current = null
    }
    const failed = () => {
      drop()
      setTrouble(true)
      timer = setTimeout(askInFront, AGAIN_MS[Math.min(failures++, AGAIN_MS.length - 1)])
    }
    // Nothing is asked while the app is hidden: coming to the front asks.
    const askInFront = () => {
      if (document.visibilityState !== 'hidden') void ask()
    }
    const ask = async () => {
      drop()
      const mine = new AbortController()
      current = mine
      timer = setTimeout(failed, ASK_WAIT_MS)
      let to = '/threads'
      try {
        const path = `/api/push/ref/${encodeURIComponent(pushRef)}`
        const res = await http.request('GET', path, undefined, { signal: mine.signal })
        const body = (await res.json()) as { thread_id?: unknown } | null
        const thread = ThreadId.safeParse(body?.thread_id)
        if (thread.success) to = `/t/${thread.data}`
      } catch (e) {
        if (current !== mine) return
        if (!isNo(e)) return failed()
      }
      if (current !== mine) return
      drop()
      nav(to, { replace: true })
    }

    void ask()
    const troubleTimer = setTimeout(() => setTrouble(true), TROUBLE_MS)
    const offFront = onAppFront(askInFront)
    window.addEventListener('online', askInFront)
    stop.current = () => {
      drop()
      clearTimeout(troubleTimer)
      offFront()
      window.removeEventListener('online', askInFront)
    }
    return () => stop.current()
  }, [pushRef, nav])

  return (
    <div className="flex flex-col items-start gap-3 p-6 text-text-2">
      <p className="m-0">Opening…</p>
      <div role="status">
        {trouble && !left && (
          <p className="m-0">
            Talos couldn't open this thread yet. Check your internet connection. Talos keeps trying while this page is
            open.
          </p>
        )}
      </div>
      {trouble && (
        <Button
          variant="ghost"
          onClick={() => {
            stop.current()
            setLeft(true)
            nav('/threads', { replace: true })
          }}
        >
          Show all threads
        </Button>
      )}
    </div>
  )
}
