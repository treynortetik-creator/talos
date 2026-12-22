// The words for a network that lets HTTPS through but blocks the live connection (socket-blocked.ts finds it out), one place
// for every screen that would otherwise say the server cannot be reached.
import { capacitorPlatform } from './native.ts'

export const liveBlockedCause = (sure: 'maybe' | 'yes') =>
  sure === 'yes'
    ? "This network blocks Talos's live connection."
    : "This network may be blocking Talos's live connection."

/** What happens meanwhile and the way out. The iPhone app's notification buttons answer by HTTPS, so they still work there. */
export function liveBlockedNext(): string {
  const ios = capacitorPlatform() === 'ios'
  return `Your messages are kept and go out once Talos connects. Cards can't be answered in the app until then. Try another network, such as mobile data${ios ? ', or answer from a Talos notification' : ''}.`
}
