// The app's front door. "/" has no screen of its own: it leads to the main thread, at its newest message, or to the thread
// list when there is no main thread. The old addresses lead the same way and also open the bell.
import { useLayoutEffect, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { noteOpen } from '../../lib/threadOpens.ts'
import { askBell } from './arrival.ts'

export function StartRoute({ bell = false }: { bell?: boolean }) {
  const navigate = useNavigate()
  const { state } = useLocation()
  const [params] = useSearchParams()
  const opensBell = bell || params.get('bell') === '1'
  const to = useStartPath()
  // On the first mount the router starts listening only after this route's own layout effects: a move made there changes the
  // address and draws nothing. One more render, still before the first paint, and it listens.
  const [listening, setListening] = useState(false)
  useLayoutEffect(() => setListening(true), [])
  // before the first paint: an app start must not show this route on its way to the thread
  useLayoutEffect(() => {
    if (to === null || !listening) return
    if (opensBell) askBell()
    noteOpen(to)
    navigate(to, { replace: true, state })
  }, [to, listening, opensBell, state, navigate])
  if (to !== null) return null
  return (
    <p role="status" className="p-6 text-text-2">
      Loading…
    </p>
  )
}

/** Where "/" leads, or null while that is not known yet. */
function useStartPath(): string | null {
  const main = useTalos((s) => s.config?.default_thread ?? 'general')
  const there = useTalos((s) => s.threads.some((t) => t.id === main && !t.archived))
  const anyThread = useTalos((s) => s.threads.length > 0)
  const configured = useTalos((s) => s.config !== null)
  const synced = useTalos((s) => s.readySeq !== undefined)
  const connection = useTalos((s) => s.connection)
  // what was saved on this device is enough: a start does not wait for the network
  if (there && (configured || synced)) return `/t/${main}`
  if (synced) return '/threads'
  if (connection === 'connecting' || connection === 'online') return null
  // no connection to ask: the thread says so itself, and fills in when the link is back
  return anyThread ? '/threads' : `/t/${main}`
}
