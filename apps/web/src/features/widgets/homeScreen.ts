// The page's half of a list on the iPhone's Home Screen: gives the installed app its narrow key once per page load, after sign-in, and
// tells it when a list changed. `ready` is what shows "Put it on my Home Screen": the installed app has the widget AND this server
// answers it, so the button never offers something that is not there.
import { WidgetKeyAnswer } from '@talos-app/protocol'
import { create } from 'zustand'
import { createHttp } from '../../lib/http.ts'
import { refreshWidgets, setWidgetKey, widgetsStatus } from '../../lib/nativeWidgets.ts'
import { useWidgets } from './widgetsStore.ts'

export const useHomeScreen = create<{ ready: boolean }>(() => ({ ready: false }))

/** A burst of ticks is one redraw. */
const REFRESH_AFTER_MS = 1000
let listening = false
function refreshOnChange(): void {
  if (listening) return
  listening = true
  let timer: ReturnType<typeof setTimeout> | undefined
  useWidgets.subscribe(() => {
    clearTimeout(timer)
    timer = setTimeout(() => void refreshWidgets(), REFRESH_AFTER_MS)
  })
  // leaving Talos is when the Home Screen comes into view: a card answered here no longer "needs you" there
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void refreshWidgets()
  })
}

export async function startWidgetsOnOpen(): Promise<void> {
  const status = await widgetsStatus()
  if (!status) return
  try {
    const key = WidgetKeyAnswer.parse(await createHttp().json('POST', '/api/widgets/key', status))
    if (key.secret && !(await setWidgetKey({ id: key.id, secret: key.secret }))) return
  } catch {
    return // an older server, or no connection: the next opening asks again
  }
  useHomeScreen.setState({ ready: true })
  refreshOnChange()
  void refreshWidgets() // opening Talos also sends the ticks a widget could not send
}
