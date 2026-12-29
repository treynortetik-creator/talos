// The one list of settings, for the search on the Settings screen and for the palette: every page, and every setting on it, with
// what it is called, other words people use for it, and where it lives. `anchor` is the id of the setting on its page; opening a
// result goes there. test/settings/settings-index.test.ts fails when a setting on a page is not listed here. Same idea as T3 Code's
// settings index (labels plus search terms); the entries and code are Talos's own.
import {
  DEV_ROWS,
  MAC_SETTINGS_ROWS,
  type MacSettingsTabId,
  OS_SANDBOX_TITLE,
  SETTINGS_PLACES,
  STOCK_THEME_IDS,
  SWITCH_NAMES,
} from '@talos-app/protocol'
import { shareSheetAvailable } from '../../lib/nativeShare.ts'
import { onOwnServer } from '../../lib/ownServer.ts'
import { foldSearchQuery, rankSearchGroups, scoreSearchTerms } from '../../lib/paletteSearch.ts'
import { hasSeasonalArt } from '../../ui/mascotClips.ts'
import { HELP_PATH } from '../help/path.ts'
import { hasJar } from '../look/lookPref.ts'
import { groupTitle, SECTION_TITLES, SETTINGS_GROUPS, type SectionId, type SettingsGroup } from './groups.ts'

/** What a setting needs to be on this device: useSettingsHere.ts knows. */
export type Need = 'phone' | 'computer' | 'iphone' | 'macApp' | 'browser' | 'voice' | 'settingsLock' | 'alwaysAllow'

type Extra = {
  needs?: Need
  /** False where it is not shown even so (nothing to show yet). */
  offered?: () => boolean
}
export type SettingEntry = Extra & {
  /** The id of the setting on its page; none for the page itself. */
  anchor?: string
  label: string
  group: SettingsGroup
  section: SectionId
  /** The page's name, shown beside the result. */
  where: string
  /** Other words people use for it. */
  terms: string
}

/** Holds the Add a tool button; a link with this hash opens Models and tools on its Tools tab. */
export const AGENT_TOOLS_ANCHOR = 'agent-tools'
export const AGENT_TOOLS_LINK = `/settings/advanced?section=session#${AGENT_TOOLS_ANCHOR}`

/** The sign-in to another agent than Claude: where a thread whose sign-in ended leads. */
export const otherAgentLink = (agent: string) => `/settings/agent-threads?section=other-agents#${agent}`

type Row = [anchor: string, label: string, terms: string, extra?: Extra]

/** The id of a This Mac row on its page. */
export const macAnchor = (id: string) => `mac-${id}`

/** The rows of one This Mac tab, with the words of the list the Mac app shares. */
const macRows = (tab: MacSettingsTabId): Row[] =>
  MAC_SETTINGS_ROWS.filter((r) => r.tab === tab).map((r) => [
    macAnchor(r.id),
    r.title,
    `${r.words.join(' ')} ${r.explanation}`,
  ])

/** By page: other words for the page, then its settings. */
const PAGES: Record<SectionId, [terms: string, ...rows: Row[]]> = {
  account: [
    'account device remove lost stolen old phone computer login sign in mac',
    ['connect-phone', 'Connect a phone', 'pair link add new device iphone android setup code'],
    ['sign-out-device', 'Sign out of this device', 'log out logout logoff leave'],
    ['sign-out-all', 'Sign out everywhere', 'log out logout all devices lost stolen'],
  ],
  names: [
    'name rename',
    ['agent-name', 'Agent name', 'rename assistant called'],
    ['owner-name', 'Your name', 'rename me my called'],
  ],
  'mac-general': ['this mac computer', ...macRows('general')],
  'mac-agent': [
    // the Mac app draws its state and buttons on top of the tab
    'this mac computer start stop restart my agent status stuck',
    ...macRows('agent'),
  ],
  'mac-accounts': ['this mac computer', ...macRows('accounts')],
  'mac-permissions': ['this mac computer allow privacy', ...macRows('permissions')],
  'mac-setup': ['this mac computer advanced', ...macRows('setup')],
  notifications: [
    'push alerts ping per thread',
    ['chat-sounds', 'Chat sounds', 'sound beep noise tap pluck mute audio volume'],
    ['master', SWITCH_NAMES['notifications.master'], 'push alerts mute silence turn off'],
    ['quiet-on', 'Quiet hours', 'sleep night do not disturb mute silence schedule start end'],
    ['names', 'Show thread names', 'notifications push preview privacy lock screen'],
    [
      'message-text',
      'Show message text in browser notifications',
      'push preview privacy lock screen words',
      { offered: () => !onOwnServer() },
    ],
    ['push-device', 'Push on this device', 'notifications browser test turn on off', { needs: 'browser' }],
    ['mac-banners', 'Banners on this Mac', 'notifications alerts permission', { needs: 'macApp' }],
    ['iphone-push', 'iPhone notifications', 'push message text preview privacy test turn on off', { needs: 'iphone' }],
    ['follow-switch', 'Show on the Lock Screen', 'live activity island box working', { needs: 'iphone' }],
  ],
  voice: [
    'speech speak talk audio sound',
    ['spoken-replies', 'Spoken replies', 'read aloud speak voice audio sound listen'],
    ['voice-on-mac', 'Voice on your Mac', 'speech speaker sample download read aloud free private', { needs: 'voice' }],
    ['driving-mode', 'Driving mode', 'car hands free read aloud'],
    ['driving-phone-voice', 'Use the phone’s voice as a fallback', 'driving car speech'],
  ],
  appearance: [
    'look design style font color colour',
    ['hide-private-details', 'Hide private details', 'privacy blur screen sharing hide show private details'],
    ['theme', 'Theme', 'dark light mode colour color night black white system'],
    [
      'colour-theme',
      'Color theme',
      `light theme dark theme day night color colour palette default ${STOCK_THEME_IDS.join(' ')}`,
    ],
    ['seasonal-looks', 'Seasonal looks', 'holiday mascot art', { needs: 'computer', offered: hasSeasonalArt }],
    ['text-size', 'Text size', 'font bigger smaller larger zoom words letters read'],
    ['chat-width-group', 'Chat width', 'wide narrow full width comfortable', { needs: 'computer' }],
    ['code-font', 'Code font and size', 'monospace font code text size'],
    ['next-message', 'Suggest my next message', 'suggestions reply gray text tab typing'],
    ['original-photos', 'Send photos at original size', 'picture image camera quality resolution compress shrink data'],
    ['icon-tiles', 'Icon tiles', 'app icon tile shape'],
    ['mascot-look', 'Look', 'amphora plain mascot jar', { offered: hasJar }],
    ['restore-defaults', "Restore this device's defaults", 'reset undo original factory'],
  ],
  shortcuts: [
    'keys keyboard hotkey',
    ['send-shortcut', 'Send messages with', 'enter command return key new line multiline'],
  ],
  agent: [
    'assistant',
    ['set-up-my-agent', 'Set up my agent', 'start onboarding personality'],
    ['agent-restart', 'Restart agent', 'stuck frozen hangs not answering reboot stop start'],
    ['manage-threads', 'Manage threads', 'order icon archive rename chats'],
    ['default-thread', 'Default thread', 'main chat where things go'],
    ['timezone', 'Timezone', 'time zone clock hour travel'],
  ],
  'thread-sessions': ['', ['thread-sessions-on', SWITCH_NAMES.dedicated, 'separate helper']],
  'other-agents': [
    'chatgpt openai codex astra another agent company',
    ['chatgpt', 'ChatGPT', 'openai codex astra sign in account plan sign out login'],
    ['gemini', 'Gemini', 'google antigravity agy sign in account plan sign out login telemetry'],
  ],
  approvals: [
    'cards permission allow ask questions security',
    ['trust-mode', 'Fewer questions', 'trust mode cards ask permission allow approve'],
    ['settings-lock', 'Lock Talos settings', 'protect changes', { needs: 'settingsLock' }],
    ['os-sandbox', OS_SANDBOX_TITLE, 'security'],
    [
      'always-allowed',
      SETTINGS_PLACES.alwaysAllowed[2],
      'permission rules remove without asking',
      { needs: 'alwaysAllow' },
    ],
    ['saved-keys', 'Saved keys', 'password secret api key token delete replace'],
    ['permission-relay', 'Show questions as cards', 'permission approve ask'],
  ],
  'memory-folders': [
    'notes files remember look in',
    ['overnight-notes', 'Tidy up notes overnight', 'fix outdated notes corrections morning brief'],
  ],
  storage: [
    'history delete space disk',
    ['chat-keep', 'Keep chats on your Mac', 'history delete old messages days forever'],
    ['media-keep', 'Keep message attachments on your Mac', 'delete files photos pictures days disk space'],
  ],
  integrations: [
    'apps connect connected',
    ['add-integration', 'Add an integration', 'connect app github stripe zapier slack calendar email'],
    ['work-thread', 'Work systems thread', 'job company where work goes'],
  ],
  share: [
    'share button safari shortcut',
    ['share-sheet', 'Use the iPhone share sheet', 'share button photos', { offered: shareSheetAvailable }],
    ['share-name', 'Create a share link', 'shortcut photos files'],
  ],
  health: [
    'status health online offline server problem slow',
    ['send-test-alert', 'Send test alert', 'notification check try', { offered: () => !onOwnServer() }],
    ['copy-diagnostics', 'Copy diagnostics', 'version status support'],
  ],
  report: [
    'bug feedback broken support',
    // a row a phone has in place of a menu entry
    ['settings-row-report-bug', 'Report a bug', 'feedback problem broken', { needs: 'phone' }],
  ],
  about: [
    'version update build which',
    ['open-source-licenses', 'Open-source licenses', 'license licence legal notices'],
  ],
  help: ['how to guide manual question support'],
  session: [
    'model opus sonnet haiku claude usage limit commands plugins new conversation',
    ['offered-model-add', 'Add a model', 'offered opus sonnet haiku claude'],
    [AGENT_TOOLS_ANCHOR, 'Add a tool', 'mcp server connector'],
  ],
  limits: ['usage plan', ['agents-at-once', 'Agents running at once', 'maximum number usage plan']],
  'work-wording': [
    'company job',
    ['work-label', 'What to call work systems', 'name company job'],
    ['work-note', 'Note shown before connecting one', 'work warning'],
    ['work-retention', 'Events from work systems', 'keep delete history'],
  ],
  'connection-keys': ['rotate secret webhook'],
  'bug-reports': ['bug', ['bug-webhook', 'Send new reports to another service', 'bug webhook address']],
  developer: [
    'guard',
    ['dev-mode', 'Developer mode', 'guards open'],
    ...DEV_ROWS.map((r): Row => [`dev-${r.key}`, r.title, 'developer guard']),
  ],
}

export const SETTINGS_INDEX: readonly SettingEntry[] = SETTINGS_GROUPS.flatMap((group) =>
  group.sections.flatMap((section): SettingEntry[] => {
    const at = { group, section, where: SECTION_TITLES[section] }
    const [pageTerms, ...rows] = PAGES[section]
    return [
      ...rows.map(([anchor, label, terms, extra]) => ({ ...at, ...extra, anchor, label, terms })),
      { ...at, label: at.where, terms: pageTerms },
    ]
  }),
)

/** Ids of the settings a link can open: the only hashes that move focus. */
export const SETTING_ANCHORS: ReadonlySet<string> = new Set(SETTINGS_INDEX.flatMap((e) => e.anchor ?? []))

export const settingKey = (e: SettingEntry) => e.anchor ?? `page-${e.section}`

export const settingsLink = (e: SettingEntry) =>
  e.section === 'help' ? HELP_PATH : `/settings/${e.group.id}?section=${e.section}${e.anchor ? `#${e.anchor}` : ''}`

/** Where a result is, as a person walks there: "Appearance & shortcuts → Appearance". */
export const settingPlace = (e: SettingEntry, phone: boolean): string =>
  [...new Set([groupTitle(e.group, phone), ...(e.anchor ? [e.where] : [])])].join(' → ')

/** Best matches first, matched as the palette matches. */
export function searchSettings(settings: readonly SettingEntry[], query: string): SettingEntry[] {
  const q = foldSearchQuery(query)
  if (!q) return []
  return rankSearchGroups([{ group: 0, items: settings }], (e, o) =>
    scoreSearchTerms(q, [e.label, e.terms], { ...o, shown: `${e.group.title} ${e.where}` }),
  ).flatMap((g) => g.ranked.map((r) => r.item))
}
