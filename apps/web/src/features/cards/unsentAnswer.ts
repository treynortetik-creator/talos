// The line on a card whose answer did not get through (#2494): the press never left this device, or it came back unanswered. It
// stays until the owner presses again or the card closes, also over a return of the connection and a visit to another thread
// (answerDrafts.ts keeps it), so nobody takes the card for answered. Nothing is ever sent again without a press.
import { useTalos } from '../../lib/client.ts'

/** What a press is called that was no plain button: typed words, several answers, a note. */
export const YOUR_ANSWER = 'Your answer'

/** `unsent`: what was pressed, "“Deny”" or `YOUR_ANSWER`. Read with the connection as it is now, so the line is never stale. */
export function useUnsentLine(unsent: string | null): string | null {
  const online = useTalos((s) => s.connection === 'online')
  const pinned = useTalos((s) => s.devicePinned)
  if (unsent === null) return null
  const what = `${unsent} didn't get through.`
  const again = unsent === YOUR_ANSWER ? 'Answer again.' : 'Press it again.'
  if (!online) return `You're offline. ${what}`
  return `${what} ${pinned ? again : 'Your Mac has to confirm this device first.'}`
}
