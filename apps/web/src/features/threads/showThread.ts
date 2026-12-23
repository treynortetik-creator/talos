import type { NavigateFunction } from 'react-router'
import { usePhonePanel } from '../phone/phoneStore.ts'

/**
 * Opens a thread, unless it is the one on screen: going there again would add a second history entry for the same page, and
 * Back would seem to do nothing. ThreadView publishes the thread on screen, so /card/:id counts as its card's thread too.
 */
export function showThread(navigate: NavigateFunction, threadId: string): void {
  if (usePhonePanel.getState().thread === threadId) return
  navigate(`/t/${threadId}`)
}
