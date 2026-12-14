import { useEffect, useRef } from 'react'
import { useTalos } from '../../lib/client.ts'

/**
 * A card's "... Nothing was sent." line describes the connection at the moment of the tap. When the connection comes back
 * the line is stale, so it goes and the card's buttons offer the retry (any other failure line stays: the phone cannot know what ran).
 */
export function useClearUnsentOnReconnect(error: string | null, clear: () => void): void {
  const online = useTalos((s) => s.connection === 'online')
  const was = useRef(online)
  useEffect(() => {
    if (online && !was.current && error?.endsWith(' Nothing was sent.')) clear()
    was.current = online
  }, [online, error, clear])
}
