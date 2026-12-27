// The iPhone shell's Home Screen plugin (apps/mobile `TalosWidgets`). Feature-detected on the globals the shell injects: a browser, the Home
// Screen web app or an older shell answers "no plugin", and then nothing on the page offers a Home Screen list. The plugin keeps the phone's
// narrow key (protocol widgets.ts) in the Keychain and tells iOS to draw again; the page never gets the key back.
import { WidgetKeyId } from '@talos-app/protocol'
import { isNativeShell } from './native.ts'

type Method = (options?: Record<string, unknown>) => Promise<unknown>
type Plugin = Partial<Record<'getStatus' | 'setKey' | 'choose' | 'refresh' | 'clear', Method>>

function plugin(scope: unknown): Plugin | null {
  try {
    const p = (scope as { Capacitor?: { Plugins?: { TalosWidgets?: unknown } } } | null | undefined)?.Capacitor?.Plugins
      ?.TalosWidgets
    return isNativeShell(scope) && typeof p === 'object' && p !== null ? (p as Plugin) : null
  } catch {
    return null
  }
}

/** Null when this app cannot put a list on the Home Screen. `have`: the name of the key it holds for this server. */
export async function widgetsStatus(scope: unknown = globalThis): Promise<{ have?: string } | null> {
  try {
    const r = (await plugin(scope)?.getStatus?.()) as { supported?: unknown; id?: unknown } | null | undefined
    if (r?.supported !== true) return null
    const id = WidgetKeyId.safeParse(r.id)
    return id.success ? { have: id.data } : {}
  } catch {
    return null
  }
}

async function call(
  name: 'setKey' | 'choose' | 'refresh' | 'clear',
  options?: Record<string, unknown>,
  scope?: unknown,
) {
  try {
    const p = plugin(scope ?? globalThis)
    if (!p?.[name]) return false
    await p[name](options)
    return true
  } catch {
    return false
  }
}

export const setWidgetKey = (key: { id: string; secret: string }) => call('setKey', key)
/** The list Apple's Add Widget screen shows first. */
export const chooseWidget = (widgetId: string) => call('choose', { widgetId })
/** The lists changed: iOS draws the widgets again, which fetches them. */
export const refreshWidgets = () => call('refresh')
/** Sign-out: this server's key goes, and with it the words the widgets keep. Quiet: it must not hold up the sign-out. */
export const clearNativeWidgets = () => call('clear')
