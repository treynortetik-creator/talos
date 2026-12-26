// The Settings list: its groups, the pages in each, and what every page is called. The screen, the search and the palette read it here.
import { SETTINGS_PLACES } from '@talos-app/protocol'
import { IconBell, IconBook, IconChat, IconLink, IconSun, IconTerminal, IconUser } from '../../ui/icons.tsx'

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
    sections: ['agent', 'thread-sessions'],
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
  notifications: 'Notifications',
  voice: 'Voice',
  appearance: 'Appearance',
  shortcuts: 'Keyboard shortcuts',
  agent: 'Agent',
  'thread-sessions': 'Thread agents',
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
