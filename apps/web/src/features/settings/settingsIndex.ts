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

/** Rows a phone has in place of menu entries, under Report a problem; a computer does not draw them. */
const PHONE_ROW = {
  group: 'help-updates',
  section: 'report',
  where: 'Report a problem',
  offered: () => window.matchMedia?.('(min-width: 768px)').matches !== true,
}

export const SETTINGS_INDEX: readonly SettingEntry[] = [
  { anchor: 'settings-nyx', label: 'Nyx', terms: 'memory nights briefing', ...PHONE_ROW },
  { anchor: 'settings-row-report-bug', label: 'Report a bug', terms: 'feedback problem broken', ...PHONE_ROW },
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
  {
    anchor: 'chat-width-group',
    label: 'Chat width',
    terms: 'wide narrow full width comfortable',
    computerOnly: true,
    ...LOOK,
  },
  { anchor: 'code-font', label: 'Code font and size', terms: 'monospace font code text size', ...LOOK },
  {
    anchor: 'original-photos',
    label: 'Send photos at original size',
    terms: 'picture image camera quality resolution compress shrink data',
    ...LOOK,
  },
  { anchor: 'icon-tiles', label: 'Icon tiles', terms: 'app icon tile shape', ...LOOK },
  {
    anchor: 'send-shortcut',
    label: 'Send messages with',
    terms: 'enter command return key new line multiline',
    computerOnly: true,
    group: 'appearance-shortcuts',
    section: 'shortcuts',
    where: 'Keyboard shortcuts',
  },
]

/** Holds the Add a tool button; a link with this hash opens Models and tools on its Tools tab. */
export const AGENT_TOOLS_ANCHOR = 'agent-tools'
export const AGENT_TOOLS_LINK = `/settings/advanced?section=session#${AGENT_TOOLS_ANCHOR}`

/** Ids of the controls the palette and the Integrations page link to: the only hashes that move focus. */
export const SETTING_ANCHORS: ReadonlySet<string> = new Set([
  ...SETTINGS_INDEX.map((e) => e.anchor),
  AGENT_TOOLS_ANCHOR,
])

export const settingsLink = (e: SettingEntry) => `/settings/${e.group}?section=${e.section}#${e.anchor}`
