// Opening the bell from outside it: at once, or on arrival when a navigation is still on its way. The phone's chrome
// closes the bell on every change of address, so a way in that also moves the page has to open it after the move.
import { create } from 'zustand'
import { setBellOpen } from '../bell/store.ts'
import { PHONE_QUERY } from '../settings/useMedia.ts'

export const useArrival = create<{ bell: boolean }>(() => ({ bell: false }))

/** The next screen the app lands on opens the bell. */
export const askBell = () => useArrival.setState({ bell: true })

/** The bell's popup, on the screen as it is: the panel on a phone, the popup by the sidebar's bell otherwise. */
export function openBell(): void {
  setBellOpen(window.matchMedia?.(PHONE_QUERY).matches ? 'phone' : 'side')
}
