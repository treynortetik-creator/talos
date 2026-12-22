// Try again on an app view that did not start. The relay drops a page after about a week, and only the Mac can send it back,
// so the frame is loaded again when the page is there (`media.ready`), never in the tap that asked for it.
import type { AppViewT } from '@talos-app/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { fetchTimeoutFor, mediaAppUrl, onMediaFetchFailed } from '../threads/media.ts'

/** Why the page did not come: no answer in time, the Mac is offline, the storage setting removed it, or any other refusal. */
export type PageMiss = 'silent' | 'offline' | 'removed' | 'refused'
export type PageBack = 'idle' | 'fetching' | PageMiss

export const pageMissText = (miss: PageMiss, agent: string): string =>
  ({
    silent: "Your Mac didn't answer. Try again.",
    offline: 'Your Mac is offline. Try again when it is back.',
    removed: `This app's page was removed from your Mac. Ask ${agent} to show the app again.`,
    refused: `Couldn't get this app's page from your Mac. Try again, or ask ${agent} to show the app again.`,
  })[miss]

/**
 * `retry` asks the Mac for the page and calls `reload` once it can load. The relay is checked in the same tap: when it still
 * has the page (the app was only slow, say) the reload does not wait for a Mac that may be offline. A page that comes after
 * the wait was given up is loaded too. `mounted` false (the card is a poster again) forgets the ask.
 */
export function usePageBack(page: AppViewT['page'], mounted: boolean, reload: () => void) {
  const client = useTalosClient()
  const [state, setState] = useState<PageBack>('idle')
  const waiting = useRef<AbortController | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  const forget = useCallback(() => {
    clearTimeout(timer.current)
    waiting.current?.abort()
    waiting.current = null
    setState('idle')
  }, [])
  const arrived = useCallback(() => {
    if (!waiting.current) return
    forget()
    reloadRef.current()
  }, [forget])

  useEffect(() => {
    if (!mounted) return
    const offReady = client.onFrame('media.ready', (f) => {
      if (f.media_id === page.media_id) arrived()
    })
    const offFail = onMediaFetchFailed(client, page.media_id, (removed, code) => {
      if (!waiting.current) return
      clearTimeout(timer.current)
      setState(removed ? 'removed' : code === 'mac_offline' ? 'offline' : 'refused')
    })
    return () => {
      offReady()
      offFail()
      forget()
    }
  }, [client, page.media_id, mounted, arrived, forget])

  const retry = () => {
    // A client that cannot ask the Mac (the fake one) can only load the frame again.
    if (!('fetchMedia' in client)) return reload()
    forget()
    const ask = new AbortController()
    waiting.current = ask
    setState('fetching')
    timer.current = setTimeout(() => setState('silent'), fetchTimeoutFor(page.size))
    ;(client as unknown as SocketClient).fetchMedia(page.media_id)
    void fetch(mediaAppUrl(page.media_id), {
      method: 'HEAD',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ask.signal,
    }).then(
      (res) => {
        if (res.ok && waiting.current === ask) arrived()
      },
      () => undefined, // the relay did not answer: the Mac's own answer or the timeout decides
    )
  }
  return { state, retry }
}
