// The iPhone shell's Home Screen plugin (apps/mobile `TalosWidgets`). Feature-detected on the globals the shell injects: a browser, the Home
// Screen web app or an older shell answers "no plugin", and nothing is called. The plugin keeps the phone's
// narrow key (protocol widgets.ts) in the Keychain and tells iOS to draw again; the page never gets the key back.
import { WidgetKeyId } from '@talos-app/protocol'
import { isNativeShell, nativePlugin } from './native.ts'

type Method = (options?: Record<string, unknown>) => Promise<unknown>
type Plugin = Partial<Record<'getStatus' | 'setKey' | 'refresh' | 'clear', Method>>

const plugin = (scope: unknown): Plugin | null =>
  isNativeShell(scope) ? nativePlugin<Plugin>(scope, 'TalosWidgets') : null

/** Null when this app has no widget. `have`: the name of the key it holds for this server. */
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

async function call(name: 'setKey' | 'refresh' | 'clear', options?: Record<string, unknown>, scope?: unknown) {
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
/** iOS draws the widget again, which asks the server. */
export const refreshWidgets = () => call('refresh')
/** Sign-out: this server's key goes, and with it the words the widget keeps. Quiet: it must not hold up the sign-out. */
export const clearNativeWidgets = () => call('clear')
