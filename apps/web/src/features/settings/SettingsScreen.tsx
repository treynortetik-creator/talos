import { MEMORY_ROOTS_FEATURE, SETTINGS_PLACES, SHARE_FEATURE } from '@talos-app/protocol'
import { type ComponentType, lazy, Suspense, useEffect, useMemo } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import {
  IconBack,
  IconBell,
  IconBook,
  IconChat,
  IconChevron,
  IconLink,
  IconSun,
  IconTerminal,
  IconUser,
} from '../../ui/icons.tsx'
import { Link } from '../../ui/link.tsx'
import { Meander } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { useAgentUnsaved } from '../agent-config/useAgentUnsaved.ts'
import { BugHeaderButton } from '../bugreport/BugButton.tsx'
import { reportFromChat } from '../bugreport/fromChat.ts'
import type { SettingsSectionProps } from '../contracts.ts'
import { AboutBuild } from '../help/HelpAbout.tsx'
import { HELP_PATH } from '../help/path.ts'
import { settingsSections as external } from '../registry.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { Banners } from '../threads/Banners.tsx'
import { BugReportsSection, ReportProblem } from './BugReportsSection.tsx'
import { DeveloperSection } from './DeveloperSection.tsx'
import { MediaRetentionSection } from './MediaRetentionSection.tsx'
import { MemoryFoldersSection } from './MemoryFoldersSection.tsx'
import { OpenSourceLicenses } from './OpenSourceLicenses.tsx'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'
import { ReadOnlyLine } from './ReadOnlyLine.tsx'
import { ShortcutsSection } from './ShortcutsSection.tsx'
import { AccountSection, AppearanceSection, ApprovalsSection, NotificationsSection } from './sections.tsx'
import { SETTING_ANCHORS } from './settingsIndex.ts'
import { PHONE_QUERY, useMediaQuery } from './useMedia.ts'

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
]

const AgentForm = lazy(() =>
  import('../agent-config/AgentSettingsSection.tsx').then((m) => ({ default: m.AgentSettingsSection })),
)
const Workers = lazy(() =>
  import('../thread-sessions/ThreadSessionsSection.tsx').then((m) => ({ default: m.ThreadSessionsSection })),
)
const Limits = lazy(() =>
  import('../thread-sessions/ThreadSessionsSection.tsx').then((m) => ({ default: m.WorkerLimits })),
)
const Wording = lazy(() => import('../integrations/WorkWording.tsx').then((m) => ({ default: m.WorkWording })))
const Apps = lazy(() => import('../integrations/IntegrationsHub.tsx').then((m) => ({ default: m.IntegrationsHub })))
const Health = lazy(() => import('../health/HealthScreen.tsx').then((m) => ({ default: m.HealthScreen })))
const ToolApprovals = lazy(() => import('../health/HealthScreen.tsx').then((m) => ({ default: m.ToolApprovals })))

const groupedPanels: Record<string, ComponentType<SettingsSectionProps>> = {
  account: AccountSection,
  names: (p) => <AgentForm {...p} page="names" />,
  agent: (p) => <AgentForm {...p} page="agent" />,
  'thread-sessions': Workers,
  integrations: () => <Apps />,
  health: () => <Health />,
  approvals: () => (
    <>
      <ApprovalsSection />
      <ToolApprovals />
    </>
  ),
  'bug-reports': BugReportsSection,
  report: ReportProblem,
  limits: Limits,
  'work-wording': Wording,
  'connection-keys': lazy(() =>
    import('../integrations/ConnectionPanel.tsx').then((m) => ({ default: m.ConnectionKeys })),
  ),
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

export function AboutSection() {
  return (
    <div className="flex flex-col gap-6">
      <h2 className="m-0 font-display text-xl font-semibold">About</h2>
      <AboutBuild />
      <OpenSourceLicenses />
    </div>
  )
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

const panelLabels: Record<string, string> = {
  'connection-keys': 'Manage connection keys',
  names: 'Names',
  approvals: SETTINGS_PLACES.alwaysAllowed[1],
  report: 'Report a problem',
  account: 'Your devices',
  session: 'Models and tools',
  developer: 'Developer safeguards',
  'bug-reports': 'Report destination',
  health: 'Connection details',
  storage: 'Chats and attachments',
  limits: 'Thread agent limit',
  'work-wording': 'Work system wording and retention',
}

/** Opening a setting from the palette lands on its control: wait for the section to load, then scroll to it and focus it. */
function useFocusAnchor(hash: string, sectionKey: string) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the link or the open section changes
  useEffect(() => {
    const id = decodeURIComponent(hash.slice(1))
    // Only the known anchors: other links (the Mac app's #devices) keep their own scrolling and focus.
    if (!SETTING_ANCHORS.has(id)) return
    let tries = 0
    let timer = 0
    const find = () => {
      const el = document.getElementById(id)
      const target = el?.matches('input,button,select,textarea,[tabindex]')
        ? el
        : (el?.querySelector<HTMLElement>('input:checked,[role=radio][aria-checked=true]') ??
          el?.querySelector<HTMLElement>('input,button,select,[role=radio]'))
      if (target) {
        target.focus()
        el?.scrollIntoView?.({ block: 'center' })
      } else if (++tries < 20) timer = window.setTimeout(find, 50)
    }
    find()
    return () => window.clearTimeout(timer)
  }, [hash, sectionKey])
}

export function SettingsScreen() {
  const { section } = useParams()
  const nav = useNavigate()
  const wide = useMediaQuery('(min-width: 768px)')
  const phone = useMediaQuery(PHONE_QUERY)
  // Shortcuts are for a keyboard: the phone does not list them.
  const sections = useSections().filter((s) => s.id !== 'shortcuts' || wide)
  const block = useWriteBlock()
  const agentUnsaved = useAgentUnsaved()
  const { search, hash } = useLocation()
  const params = new URLSearchParams(search)
  const group = SETTINGS_GROUPS.find((g) => g.id === section)
  useFocusAnchor(hash, `${section}/${params.get('section')}`)
  const oldSection = section === 'connection' ? 'health' : section
  const oldGroup = SETTINGS_GROUPS.find((g) => g.sections.includes(oldSection ?? ''))
  const activeId = params.get('section') ?? group?.sections[0]
  const active = sections.find((s) => s.id === activeId)
  const Component = groupedPanels[activeId ?? ''] ?? active?.Component
  const synced =
    WRITES_SYNCED_CONFIG.includes(activeId ?? '') || ['names', 'limits', 'work-wording'].includes(activeId ?? '')
  const workers = useWorkersStatus()
  const dedicated = useTalos((s) => s.config?.dedicated?.enabled)
  const hasWork = useTalos((s) => Boolean(s.config?.work))
  const share = useFeature(SHARE_FEATURE)
  const folders = useFeature(MEMORY_ROOTS_FEATURE)
  const available = (id: string) => {
    if (id === 'share') return share !== 'off'
    if (id === 'memory-folders') return folders !== 'off'
    if (id === 'limits') return Boolean(workers?.supported)
    if (id === 'thread-sessions') return Boolean(workers || dedicated)
    if (id === 'work-wording') return hasWork
    return id !== 'shortcuts' || wide
  }

  if (!group && section) {
    if (section === 'help') return <Navigate to={HELP_PATH} replace />
    if (!oldSection || !oldGroup || !sections.some((s) => s.id === oldSection))
      return <Navigate to="/settings" replace />
    // an old bookmark lands on the grouped panel that now owns that section's controls
    params.set('section', oldSection)
    return <Navigate to={`/settings/${oldGroup.id}?${params}${hash}`} replace />
  }
  if (group && (!group.sections.includes(activeId ?? '') || (activeId === 'shortcuts' && !wide)))
    return <Navigate to={`/settings/${group.id}`} replace />
  if (activeId === 'help') return <Navigate to={HELP_PATH} replace />
  if (wide && !section) return <Navigate to="/settings/account-devices" replace />

  // A phone has no shortcuts page, so nothing there promises one.
  const titleOf = (g: (typeof SETTINGS_GROUPS)[number]) =>
    phone && g.id === 'appearance-shortcuts' ? 'Appearance' : g.title
  const nameOf = (id: string) => panelLabels[id] ?? sections.find((s) => s.id === id)?.title
  const links = group?.sections.filter(available) ?? []
  // On a phone a single link to the page already open is left out, and so is a group title that only repeats the page's own.
  const showLinks = !(phone && links.length === 1 && links[0] === activeId)

  const list = (
    <nav
      aria-label="Settings sections"
      className={cn(
        'flex flex-col',
        wide
          ? 'min-h-0 w-64 shrink-0 overflow-y-auto gap-0.5 border-r border-line p-2'
          : 'min-h-0 min-w-0 flex-1 overflow-y-auto p-4',
      )}
    >
      <div
        className={cn(
          'flex flex-col',
          !wide && 'incised shrink-0 divide-y divide-line overflow-hidden rounded-card bg-surface p-1',
        )}
      >
        {SETTINGS_GROUPS.map((s) => {
          const Icon = s.icon
          return (
            <Link
              key={s.id}
              to={
                s.id === 'account-devices' && agentUnsaved.names
                  ? '/settings/account-devices?section=names'
                  : `/settings/${s.id}`
              }
              aria-current={s.id === group?.id ? 'page' : undefined}
              className={cn(
                'flex min-h-14 items-center gap-3 px-4 text-base transition-colors duration-[var(--dur-1)] ease-talos hover:bg-surface-2 md:min-h-11 md:rounded-button md:px-3 md:text-sm',
                s.id === group?.id && wide ? 'bg-surface-2 font-semibold' : '',
              )}
            >
              <Icon width={20} height={20} className="shrink-0 text-text-2" />
              <span className="min-w-0 flex-1">
                {titleOf(s)}
                <span className="block text-xs font-normal text-text-2">{s.task}</span>
              </span>
              {(s.id === 'agent-threads' && agentUnsaved.agent) ||
              (s.id === 'account-devices' && agentUnsaved.names) ? (
                <span data-testid="agent-unsaved-marker" className="shrink-0 text-xs font-medium text-warn">
                  Unsaved changes
                </span>
              ) : null}
              <IconChevron width={18} height={18} className="text-text-2 md:hidden" />
            </Link>
          )
        })}
      </div>
      {/* a phone's menu is short: these two live here */}
      {!wide && (
        <div className="incised mt-4 flex shrink-0 flex-col divide-y divide-line overflow-hidden rounded-card bg-surface p-1">
          <Link to="/memory" className="flex min-h-14 items-center gap-3 px-4 text-base">
            <GreekIcon name="nyx" />
            Nyx
          </Link>
          <button
            type="button"
            data-testid="settings-row-report-bug"
            onClick={() => void reportFromChat(nav)}
            className="flex min-h-14 items-center gap-3 px-4 text-left text-base"
          >
            <GreekIcon name="bug" />
            Report a bug
          </button>
        </div>
      )}
    </nav>
  )

  const body = (
    <div className="mx-auto w-full max-w-2xl p-4" data-testid="settings-body">
      {group && (
        <>
          {(showLinks || titleOf(group) !== nameOf(activeId ?? '')) && (
            <h2 className={cn('m-0 font-display text-xl font-semibold', !showLinks && 'mb-3')}>{titleOf(group)}</h2>
          )}
          {showLinks && (
            <nav aria-label={titleOf(group)} className="my-3 flex flex-wrap gap-2 border-b border-line pb-3">
              {links.map((id) => (
                <Link
                  key={id}
                  aria-current={activeId === id ? 'page' : undefined}
                  className={cn(
                    'inline-flex min-h-11 items-center rounded-button px-3 text-sm',
                    activeId === id ? 'bg-surface-2 font-semibold' : 'text-accent-text underline',
                  )}
                  to={id === 'help' ? HELP_PATH : `/settings/${group.id}?section=${id}`}
                >
                  {nameOf(id)}
                </Link>
              ))}
            </nav>
          )}
        </>
      )}
      {Component && (
        <Suspense fallback={<p className="text-text-2">Loading…</p>}>
          {synced && block === 'link' ? (
            <p role="status" data-testid="settings-not-connected" className="m-0 mb-3 text-sm text-text-2">
              {NOT_CONNECTED_LINE}
            </p>
          ) : null}
          {/* the agent's own form (Agent, Names) shows the same line under its heading */}
          {synced && block === 'mac' && activeId !== 'agent' && activeId !== 'names' ? (
            <div className="mb-3">
              <ReadOnlyLine />
            </div>
          ) : null}
          <Component
            key={activeId}
            readOnly={block !== null && synced}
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
          {section && (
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
        {wide || !section ? list : null}
        {(wide || section) && (
          <ScrollRegion label="Settings content" className="min-h-0 flex-1 overflow-y-auto">
            {body}
          </ScrollRegion>
        )}
      </div>
    </div>
  )
}
