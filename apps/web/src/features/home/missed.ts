// "What did I miss?": when there is something to catch up on, and what a tap does. Shared by Home and the bell.
import type { NavigateFunction } from 'react-router'
import type { ClientState, useTalosClient } from '../../lib/client.ts'

export const hasMissed = (catchup: ClientState['catchup']): boolean =>
  catchup !== null &&
  (catchup.open_cards > 0 ||
    // the Inbox's items are on no list, so nothing would ever clear them here
    catchup.threads.some((t) => (t.unread > 0 && t.thread_id !== 'inbox') || t.needs_you) ||
    Object.values(catchup.overnight?.counts ?? {}).some((n) => n > 0))

export function askWhatDidIMiss(
  client: ReturnType<typeof useTalosClient>,
  navigate: NavigateFunction,
  threadId: string,
): void {
  void client.sendMessage({ threadId, text: 'What did I miss?', intent: 'what_did_i_miss' })
  navigate(`/t/${threadId}`)
}
