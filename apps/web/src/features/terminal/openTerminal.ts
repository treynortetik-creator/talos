// Where a message's "Open terminal" action (protocol MessageAction) goes. In the Mac app: its native Terminal screen, on the thread's tab.
// On the phone and in a browser: the same /terminal route, which shows them the remote terminal (remote/RemoteTerminalScreen.tsx) once
// the Mac lists term-view/1. There the owner picks what to open with a tap on a card: the action only brings him to the cards, it
// never picks or opens anything itself (nothing an agent writes may point at a card), so the thread is not preselected. The
// remote screen's own rule is in its header comment (remote/RemoteTerminalScreen.tsx).
import { TERM_VIEW_FEATURE } from '@talos-app/protocol'
import type { NavigateFunction } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { getShell } from '../../lib/native/shell.ts'
import { useTerminalSessions } from './sessions.ts'

/** Whether the Mac lists the remote terminal (term-view/1): the one check behind the sidebar's and the phone menu's Terminal entry. */
export const useTermViewListed = (): boolean =>
  useTalos((s) => s.presence.features?.includes(TERM_VIEW_FEATURE) === true)

/** Can this client show a terminal? The Mac app always; a phone or a browser once the Mac lists the remote view (term-view/1). */
export const canOpenTerminal = (macFeatures?: readonly string[]): boolean =>
  getShell() !== null || macFeatures?.includes(TERM_VIEW_FEATURE) === true

/** Opens the Terminal screen: in the Mac app on `thread`'s tab (picked as soon as the tab list has it); elsewhere, the remote cards. */
export function openTerminal(thread: string, navigate: NavigateFunction): void {
  if (getShell() !== null) useTerminalSessions.getState().want(thread)
  navigate('/terminal')
}
