// What a thread session's --settings says about plugins (enabledPlugins), kept out of worker-spec.ts: the two channel plugins are always off; with an MCP list
// every installed plugin that is not on it is off too; and the thread's own plugin list (`threads.<id>.plugins`, the installed ones, checked by the planner)
// switches its plugins ON for this session only. User scope is never touched: a thread session reads user settings only, and this --settings outranks them.
import { MCP_CHANNEL_PLUGINS, PluginKey } from '@talos-app/protocol'

export const TELEGRAM_PLUGIN = 'telegram@claude-plugins-official'
export const IMESSAGE_PLUGIN = 'imessage@claude-plugins-official'

/** A messaging channel plugin by NAME, from any marketplace (the MCP side's rule too): never on a thread's list. */
export const isChannelPluginKey = (key: string): boolean =>
  (MCP_CHANNEL_PLUGINS as readonly string[]).includes(key.split('@')[0] ?? '')

/** The enabledPlugins of a launch. A thread's own plugin is on unless it is a channel plugin, not a plain key, or the MCP plan turned it off (a list is about servers). */
export function workerPluginSwitches(
  own: readonly string[] | undefined,
  disabled: readonly string[] | undefined,
  isInstruction: (key: string) => boolean,
): Record<string, boolean> {
  const plugins: Record<string, boolean> = { [TELEGRAM_PLUGIN]: false, [IMESSAGE_PLUGIN]: false }
  for (const key of disabled ?? []) if (!isInstruction(key)) plugins[key] = false
  for (const key of own ?? [])
    if (!isChannelPluginKey(key) && !(disabled ?? []).includes(key) && PluginKey.safeParse(key).success)
      plugins[key] = true
  return plugins
}

/** The last check: a channel plugin that is not off, or a plugin switched on that is not a plain name@marketplace key or is a channel plugin. */
export const pluginSwitchesRefused = (plugins: Record<string, unknown>): boolean =>
  plugins[TELEGRAM_PLUGIN] !== false ||
  plugins[IMESSAGE_PLUGIN] !== false ||
  Object.entries(plugins).some(([k, v]) => v === true && (!PluginKey.safeParse(k).success || isChannelPluginKey(k)))
