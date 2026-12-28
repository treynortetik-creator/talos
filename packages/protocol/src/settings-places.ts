// The Settings pages the Mac's notices send people to, spelled as the app spells them. The Settings screen draws these same strings
// (apps/web/src/features/settings), so renaming a page here renames it in the notice too (#2345).
export const SETTINGS_PLACES = {
  /** The connected devices, each with Remove: the page's first panel. */
  devices: ['Account & devices'],
  /** The list of what goes ahead without a card: the page, its panel, the title inside the panel. */
  alwaysAllowed: ['Privacy & sharing', 'Approvals', 'Always allowed'],
} as const

/** Switches whose name in Settings is not the agent's name for them (settings-table.ts): what a person looks for on the page. */
export const SWITCH_NAMES = {
  'notifications.master': 'Chat notifications',
  dedicated: 'Allow threads to have their own agent',
} as const

/** The way to a place, as a person follows it: "Settings → Privacy & sharing → Approvals → Always allowed". */
export const settingsPath = (place: keyof typeof SETTINGS_PLACES): string =>
  ['Settings', ...SETTINGS_PLACES[place]].join(' → ')
