// Find inside the conversation: the bar lies over the chat, or takes the header's place on the phone. The raw feed has none.
// Moved out of ThreadScreen.tsx (size): whether the bar is up, and what the Timeline is handed for it.
import { ownValue } from '@talos-app/protocol'
import { useCallback, useEffect, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { offerFind } from '../find/openFind.ts'
import type { FindRequest } from '../find/ThreadFind.tsx'

export function useThreadFindBar(o: {
  threadId: string
  /** The thread is drawn. */
  onScreen: boolean
  raw: boolean
  phone: boolean
  /** The phone's search panel is up. */
  searching: boolean
  closeSearch: () => void
}) {
  const { threadId, onScreen, raw, phone, searching, closeSearch } = o
  const client = useTalosClient()
  const [finding, setFinding] = useState<{ words?: string; target?: string } | null>(null)
  const [findAsk, setFindAsk] = useState(0)
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  if (raw && finding) setFinding(null)
  const openFindBar = useCallback(() => {
    setFinding((f) => f ?? {})
    setFindAsk((n) => n + 1)
  }, [])
  useEffect(
    () => (onScreen && !raw && !(phone && searching) ? offerFind(threadId, openFindBar) : undefined),
    [onScreen, raw, phone, searching, threadId, openFindBar],
  )
  /** While the phone's search panel is up it covers the chat, so the bar waits until it has gone. */
  const request = (): FindRequest | undefined =>
    finding && !(phone && searching)
      ? {
          ...finding,
          ask: findAsk,
          host,
          phone,
          onClose: () => {
            setFinding(null)
            // the phone's magnifier takes the focus back by itself; in a wide window the message box does
            if (!phone) document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus()
          },
        }
      : undefined
  /**
   * A result tapped in the search panel: close the panel and stand on that message. One not loaded in the chat, or a chat that
   * is not on screen, goes the old way (the message in its context).
   */
  const findHit = (words: string, messageId: string) => {
    const held = ownValue(client.store.getState().messages, threadId) ?? []
    if (raw || !held.some((m) => m.id === messageId)) return false
    setFinding({ words, target: messageId })
    closeSearch()
    return true
  }
  return { open: finding !== null, setHost, request, findHit }
}
