// The page's half of the widget Talos on the iPhone's Home Screen: gives the installed app its narrow key once per page load, after sign-in,
// and tells it to draw again when Talos is opened or left.
import { WidgetKeyAnswer } from '@talos-app/protocol'
import { createHttp } from '../../lib/http.ts'
import { refreshWidgets, setWidgetKey, widgetsStatus } from '../../lib/nativeWidgets.ts'

let listening = false
function refreshOnLeave(): void {
  if (listening) return
  listening = true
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
  refreshOnLeave()
  void refreshWidgets()
}
