// Where a setting of the agent's Mac is, in a sentence. The Mac app has them in Settings, under This Mac (and the same tabs in a window of its
// own); a Mac app from before that says in its features that it does not, and there they are in a window with other names.
import { MAC_SETTINGS_TABS, type MacSettingsTabId, SHELL_FEATURE_MAC_SETTINGS } from '@talos-app/protocol'
import { rememberedMacAppFeatures } from './macAppFeatures.ts'

const OLDER: Record<MacSettingsTabId, string> = {
  general: 'General',
  agent: 'Your agent',
  accounts: 'Phone & Mac',
  permissions: 'Privacy & access',
  setup: 'Advanced',
}

/** The Mac last said what its app can do, and these settings were not in it. Not known: not older. */
export function olderMacApp(features = rememberedMacAppFeatures()): boolean {
  return features.length > 0 && !features.includes(SHELL_FEATURE_MAC_SETTINGS)
}

export function macPlace(tab: MacSettingsTabId, older = olderMacApp()): string {
  if (older) return `Mac Permissions & Startup → ${OLDER[tab]}`
  return `Settings → This Mac → ${MAC_SETTINGS_TABS.find((t) => t.id === tab)?.title}`
}
