// Try again on an app view that did not start. The relay drops a page after about a week, and only the Mac can send it back,
// so the frame is loaded again when the page is there (`media.ready`), never in the tap that asked for it.
import { type AppViewT, RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import { type AskMiss, askMacForFile, canAskMac } from '../threads/askMac.ts'
import { mediaAppUrl } from '../threads/media.ts'

export type PageBack = 'idle' | 'fetching' | AskMiss

export const pageMissText = (miss: AskMiss, agent: string): string =>
  ({
    silent: "Your Mac didn't answer. Try again.",
    offline: macWords('Your Mac is offline. Try again when it is back.'),
    removed: `This app's page was removed from your Mac. Ask ${agent} to show the app again.`,
    full: `Couldn't load this app's page. ${RELAY_STORAGE_LOW.message}`,
    refused: `Couldn't get this app's page from your Mac. Try again, or ask ${agent} to show the app again.`,
    app_offline: "You're offline. Try again when you're back online.",
    unpinned: "Your Mac hasn't confirmed this device yet. Try again once it has.",
  })[miss]

/**
 * `retry` asks the Mac for the page and calls `reload` once it can load. The relay is checked in the same tap: when it still
 * has the page (the app was only slow, say) the reload does not wait for a Mac that may be offline. A page that comes after
 * the wait was given up is loaded too. `mounted` false (the card is a poster again) forgets the ask.
 */
export function usePageBack(page: AppViewT['page'], mounted: boolean, reload: () => void) {
  const client = useTalosClient()
  const [state, setState] = useState<PageBack>('idle')
  /** Ends the ask that is open. */
  const waiting = useRef<(() => void) | null>(null)
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  const forget = useCallback(() => {
    waiting.current?.()
    waiting.current = null
    setState('idle')
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: another client, page or mount ends the ask made for the last one
  useEffect(() => forget, [client, page.media_id, mounted, forget])

  const retry = () => {
    // A client that cannot ask the Mac (the fake one) can only load the frame again.
    if (!canAskMac(client)) return reload()
    forget()
    setState('fetching')
    const probe = new AbortController()
    const arrived = () => {
      if (probe.signal.aborted) return
      forget()
      reloadRef.current()
    }
    const endAsk = askMacForFile(client, page, { ready: arrived, miss: setState, sent: () => setState('fetching') })
    waiting.current = () => {
      probe.abort()
      endAsk()
    }
    void fetch(mediaAppUrl(page.media_id), {
      method: 'HEAD',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: probe.signal,
    }).then(
      (res) => {
        if (res.ok) arrived()
      },
      () => undefined, // the relay did not answer: the Mac's own answer or the timeout decides
    )
  }
  return { state, retry }
}
