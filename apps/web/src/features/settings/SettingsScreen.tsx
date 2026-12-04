// `/settings` (8.5): the sections list on phones, two columns on tablet and up. WP6 provides Account, Notifications,
// Connection and Appearance; Agent, Voice and Integrations come from the registry and are merged by `order`.

import { type ComponentType, Suspense, useMemo } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router'
import { cn } from '../../ui/cn.ts'
import {
  IconBack,
  IconBell,
  IconBook,
  IconBug,
  IconChat,
  IconChevron,
  IconLink,
  IconMic,
  IconPlug,
  IconSettings,
  IconSun,
  IconTerminal,
  IconUser,
} from '../../ui/icons.tsx'
import { Meander } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { useAgentUnsaved } from '../agent-config/useAgentUnsaved.ts'
import { BugHeaderButton } from '../bugreport/BugButton.tsx'
import type { SettingsSectionProps } from '../contracts.ts'
import { AboutBuild } from '../help/HelpAbout.tsx'
import { HELP_PATH } from '../help/path.ts'
import { settingsSections as external } from '../registry.ts'
import { Banners } from '../threads/Banners.tsx'
import { BugReportsSection } from './BugReportsSection.tsx'
import { DeveloperSection } from './DeveloperSection.tsx'
import { MediaRetentionSection } from './MediaRetentionSection.tsx'
import { MemoryFoldersSection } from './MemoryFoldersSection.tsx'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'
import { ShortcutsSection } from './ShortcutsSection.tsx'
import { AccountSection, AppearanceSection, NotificationsSection } from './sections.tsx'
import { useMediaQuery } from './useMedia.ts'

const SECTION_ICON: Record<string, typeof IconSettings> = {
  account: IconUser,
  notifications: IconBell,
  agent: IconChat,
  voice: IconMic,
  integrations: IconPlug,
  health: IconLink,
  appearance: IconSun,
  help: IconBook,
  'bug-reports': IconBug,
  developer: IconTerminal,
  about: IconBook,
}

type Def = { id: string; title: string; order: number; Component?: ComponentType<SettingsSectionProps>; href?: string }

/** Sections that write synced config through the Mac: read-only, and said so, while the Mac is offline (audit U11). */
export const WRITES_SYNCED_CONFIG = [
  'agent',
  'notifications',
  'voice',
  'thread-sessions',
  'session',
  'storage',
  'bug-reports',
  'developer',
]

function AboutSection() {
  return <AboutBuild />
}

export function useSections(): Def[] {
  return useMemo(
    () =>
      [
        { id: 'account', title: 'Account', order: 1, Component: AccountSection },
        { id: 'notifications', title: 'Notifications', order: 2, Component: NotificationsSection },
        ...external,
        { id: 'appearance', title: 'Appearance', order: 7, Component: AppearanceSection },
        { id: 'storage', title: 'Storage', order: 7.5, Component: MediaRetentionSection },
        { id: 'memory-folders', title: 'Memory folders', order: 7.6, Component: MemoryFoldersSection },
        { id: 'shortcuts', title: 'Keyboard shortcuts', order: 8, Component: ShortcutsSection },
        { id: 'bug-reports', title: 'Bug reports', order: 9, Component: BugReportsSection },
        // after Bug reports, before About: the guards are for working on Talos, not for everyday use
        { id: 'developer', title: 'Developer', order: 9.5, Component: DeveloperSection },
        // which build is running here, on the server and on the computer: "which version am I on" at a glance
        { id: 'about', title: 'About', order: 98, Component: AboutSection },
        // The last row: Talos Help is its own page (one text, shared with the Mac app's Help menu).
        { id: 'help', title: 'Help', order: 99, href: HELP_PATH },
      ].sort((a, b) => a.order - b.order) as Def[],
    [],
  )
}

export function SettingsScreen({ children }: { children?: React.ReactNode }) {
  const { section } = useParams()
  const nav = useNavigate()
  const wide = useMediaQuery('(min-width: 768px)')
  // Shortcuts are for a keyboard: the phone does not list them.
  const sections = useSections().filter((s) => s.id !== 'shortcuts' || wide)
  const block = useWriteBlock()
  const agentUnsaved = useAgentUnsaved()
  const active = sections.find((s) => s.id === section)

  // The old Connection page now lives in Health.
  if (section === 'connection') return <Navigate to="/settings/health" replace />
  if (section && !active && !children) return <Navigate to="/settings" replace />
  // A section that is its own screen (Integrations, Health) opens on its route
  if (active?.href && !children) return <Navigate to={active.href} replace />
  if (wide && !section && !children) return <Navigate to="/settings/account" replace />

  const list = (
    <nav
      aria-label="Settings sections"
      className={cn(
        'flex flex-col',
        wide ? 'w-64 shrink-0 gap-0.5 border-r border-line p-2' : 'min-h-0 min-w-0 flex-1 overflow-y-auto p-4',
      )}
    >
      <div
        className={cn(
          'flex flex-col',
          !wide && 'incised shrink-0 divide-y divide-line overflow-hidden rounded-card bg-surface p-1',
        )}
      >
        {sections.map((s) => {
          const Icon = SECTION_ICON[s.id] ?? IconSettings
          return (
            <Link
              key={s.id}
              to={s.href ?? `/settings/${s.id}`}
              aria-current={s.id === section ? 'page' : undefined}
              className={cn(
                'flex min-h-14 items-center gap-3 px-4 text-base transition-colors duration-[var(--dur-1)] ease-talos hover:bg-surface-2 md:min-h-11 md:rounded-button md:px-3 md:text-sm',
                s.id === section && wide ? 'bg-surface-2 font-semibold' : '',
              )}
            >
              <Icon width={20} height={20} className="shrink-0 text-text-2" />
              <span className="flex-1">{s.title}</span>
              {s.id === 'agent' && agentUnsaved ? (
                <span data-testid="agent-unsaved-marker" className="shrink-0 text-xs font-medium text-warn">
                  Unsaved changes
                </span>
              ) : null}
              <IconChevron width={18} height={18} className="text-text-2 md:hidden" />
            </Link>
          )
        })}
      </div>
    </nav>
  )

  const body = children ?? (
    <div className="mx-auto w-full max-w-2xl p-4" data-testid="settings-body">
      {active?.Component && (
        <Suspense fallback={<p className="text-text-2">Loading…</p>}>
          {WRITES_SYNCED_CONFIG.includes(active.id) && block === 'link' ? (
            <p role="status" data-testid="settings-not-connected" className="m-0 mb-3 text-sm text-text-2">
              {NOT_CONNECTED_LINE}
            </p>
          ) : null}
          <active.Component
            readOnly={block !== null && WRITES_SYNCED_CONFIG.includes(active.id)}
            readOnlyWhy={block === 'link' ? 'reconnecting' : 'mac'}
          />
        </Suspense>
      )}
    </div>
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="top-band">
        <header className="flex items-center gap-1 px-2 pt-[env(safe-area-inset-top)]">
          {(section || children) && (
            <button
              type="button"
              aria-label="Back to settings"
              onClick={() => nav(wide ? '/' : '/settings')}
              className="grid size-11 place-items-center md:hidden"
            >
              <IconBack />
            </button>
          )}
          <h1 className="m-0 flex-1 py-3.5 pl-2 font-display text-2xl font-semibold">Settings</h1>
          <BugHeaderButton />
        </header>
        <Meander />
      </div>
      <Banners />
      <div className="flex min-h-0 flex-1">
        {wide || (!section && !children) ? list : null}
        {(wide || section || children) && (
          <ScrollRegion label="Settings content" className="min-h-0 flex-1 overflow-y-auto">
            {body}
          </ScrollRegion>
        )}
      </div>
    </div>
  )
}
