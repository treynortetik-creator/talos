// The Settings list: its groups, the pages in each, and what every page is called. The screen, the search and the palette read it here.
import { SETTINGS_PLACES } from '@talos-app/protocol'
import { IconBell, IconBook, IconChat, IconLaptop, IconLink, IconSun, IconTerminal, IconUser } from '../../ui/icons.tsx'

// The section IDs are also the old bookmarks. Keep those routes independent of the words in the list.
export const SETTINGS_GROUPS = [
  {
    id: 'account-devices',
    title: SETTINGS_PLACES.devices[0],
    task: 'Connect my phone',
    icon: IconUser,
    sections: ['account', 'names'],
  },
  {
    // only in the window of a Mac app that answers for these (settingsGroups): the rows are MAC_SETTINGS_ROWS
    id: 'this-mac',
    title: 'This Mac',
    task: 'Keep working when I close Talos',
    icon: IconLaptop,
    sections: ['mac-general', 'mac-agent', 'mac-accounts', 'mac-permissions', 'mac-setup'],
  },
  {
    id: 'notifications-voice',
    title: 'Notifications & voice',
    task: 'Let me sleep until morning',
    icon: IconBell,
    sections: ['notifications', 'voice'],
  },
  {
    id: 'appearance-shortcuts',
    title: 'Appearance & shortcuts',
    task: 'Make the words bigger',
    icon: IconSun,
    sections: ['appearance', 'shortcuts'],
  },
  {
    id: 'agent-threads',
    title: 'My agent & threads',
    task: 'Keep working when I close Talos',
    icon: IconChat,
    sections: ['agent', 'thread-sessions', 'other-agents'],
  },
  {
    id: 'privacy-sharing',
    title: SETTINGS_PLACES.alwaysAllowed[0],
    task: 'What can my agent see?',
    icon: IconLink,
    sections: ['approvals', 'memory-folders', 'storage', 'integrations', 'share'],
  },
  {
    id: 'help-updates',
    title: 'Help & updates',
    task: 'Why didn’t my message arrive?',
    icon: IconBook,
    sections: ['health', 'report', 'about', 'help'],
  },
  {
    id: 'advanced',
    title: 'Advanced',
    task: 'Set up and maintain Talos',
    icon: IconTerminal,
    sections: ['session', 'limits', 'work-wording', 'connection-keys', 'bug-reports', 'developer'],
  },
] as const

export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]
export type SectionId = SettingsGroup['sections'][number]

export const SECTION_TITLES: Record<SectionId, string> = {
  account: 'Your devices',
  names: 'Names',
  'mac-general': 'General',
  'mac-agent': 'Agent',
  'mac-accounts': 'Accounts',
  'mac-permissions': 'Permissions',
  'mac-setup': 'Setup',
  notifications: 'Notifications',
  voice: 'Voice',
  appearance: 'Appearance',
  shortcuts: 'Keyboard shortcuts',
  agent: 'Agent',
  'thread-sessions': 'Thread agents',
  'other-agents': 'Other agents',
  approvals: SETTINGS_PLACES.alwaysAllowed[1],
  'memory-folders': 'Memory folders',
  storage: 'Chats and attachments',
  integrations: 'Integrations',
  share: 'Share from other apps',
  health: 'Connection details',
  report: 'Report a problem',
  about: 'About',
  help: 'Help',
  session: 'Models and tools',
  limits: 'Thread agent limit',
  'work-wording': 'Work system wording and retention',
  'connection-keys': 'Manage connection keys',
  'bug-reports': 'Report destination',
  developer: 'Developer safeguards',
}

/** A phone has no shortcuts page, so nothing there promises one. */
export const groupTitle = (g: SettingsGroup, phone: boolean): string =>
  phone && g.id === 'appearance-shortcuts' ? 'Appearance' : g.title

/** The groups this window shows: This Mac is there only when the Mac app answers for its settings (thismac/available.ts). */
export const settingsGroups = (thisMac: boolean): readonly SettingsGroup[] =>
  thisMac ? SETTINGS_GROUPS : SETTINGS_GROUPS.filter((g) => g.id !== 'this-mac')

/** The line under a group. With This Mac beside it, "Keep working" is said there, and My agent & threads says what it does. */
export const groupTask = (g: SettingsGroup, thisMac: boolean): string =>
  thisMac && g.id === 'agent-threads' ? 'Restart my agent' : g.task
