// Every setting the palette can find on its own: what it is called, other words people use for it, and where it lives.
// `anchor` is the id of the control in its section; opening a result focuses it. Same idea as T3 Code's settings index
// (labels plus search terms); the entries and code are Talos's own.

import { hasSeasonalArt } from '../../ui/mascotClips.ts'

export type SettingEntry = {
  /** The id of the control on the page. */
  anchor: string
  label: string
  /** Settings group (the route) and the section inside it. */
  group: string
  section: string
  /** The section's name, shown beside the result. */
  where: string
  /** Other words people use for it. */
  terms: string
  /** Not on a phone: hidden there, as the control is. */
  computerOnly?: boolean
  /** False where the control is not shown even on this device (nothing to show yet): hidden from the palette too. */
  offered?: () => boolean
}

const NOTIFY = { group: 'notifications-voice', section: 'notifications', where: 'Notifications' } as const
const LOOK = { group: 'appearance-shortcuts', section: 'appearance', where: 'Appearance' } as const

export const SETTINGS_INDEX: readonly SettingEntry[] = [
  { anchor: 'chat-sounds', label: 'Chat sounds', terms: 'sound beep noise tap pluck mute audio', ...NOTIFY },
  { anchor: 'master', label: 'Chat notifications', terms: 'push alerts mute silence turn off', ...NOTIFY },
  { anchor: 'quiet-on', label: 'Quiet hours', terms: 'sleep night do not disturb mute schedule', ...NOTIFY },
  {
    anchor: 'message-text',
    label: 'Show message text in notifications',
    terms: 'push preview privacy lock screen',
    ...NOTIFY,
  },
  { anchor: 'theme', label: 'Theme', terms: 'dark light mode colour color night', ...LOOK },
  {
    anchor: 'seasonal-looks',
    label: 'Seasonal looks',
    terms: 'holiday mascot art',
    computerOnly: true,
    offered: hasSeasonalArt,
    ...LOOK,
  },
  { anchor: 'text-size', label: 'Text size', terms: 'font bigger smaller larger zoom words', ...LOOK },
  { anchor: 'chat-width-group', label: 'Chat width', terms: 'wide narrow full width comfortable', ...LOOK },
  { anchor: 'code-font', label: 'Code font and size', terms: 'monospace font code text size', ...LOOK },
  { anchor: 'icon-tiles', label: 'Icon tiles', terms: 'app icon tile shape', ...LOOK },
]

/** Ids of the controls the palette links to: the only hashes that move focus. */
export const SETTING_ANCHORS: ReadonlySet<string> = new Set(SETTINGS_INDEX.map((e) => e.anchor))

export const settingsLink = (e: SettingEntry) => `/settings/${e.group}?section=${e.section}#${e.anchor}`

/** What a word typed into the palette matches: the name, the section, or any of the other words. */
export const settingMatches = (e: SettingEntry, q: string) =>
  `${e.label} ${e.where} ${e.terms}`.toLowerCase().includes(q)
