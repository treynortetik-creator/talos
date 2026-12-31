import type { MacSettingsTabId } from '@talos-app/protocol'
import { type ComponentType, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { TEXT_SIZE_PERCENT, useTextSize } from '../../lib/theme.ts'
import { cn } from '../../ui/cn.ts'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import { IconBack, IconChevron } from '../../ui/icons.tsx'
import { lazyPage, lazyPanel } from '../../ui/lazyPanel.tsx'
import { Link } from '../../ui/link.tsx'
import { Meander } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { useAgentUnsaved } from '../agent-config/useAgentUnsaved.ts'
import { BugHeaderButton } from '../bugreport/BugButton.tsx'
import { reportFromChat } from '../bugreport/fromChat.ts'
import type { SettingsSectionProps } from '../contracts.ts'
import { HELP_PATH } from '../help/path.ts'
import { settingsSections as external } from '../registry.ts'
import { Banners } from '../threads/Banners.tsx'
import { groupTask, groupTitle, SECTION_TITLES, SETTINGS_GROUPS, type SectionId, settingsGroups } from './groups.ts'
import { OpenSourceLicenses } from './OpenSourceLicenses.tsx'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'
import { ReadOnlyLine } from './ReadOnlyLine.tsx'
import { SettingsSearch } from './SettingsSearch.tsx'
import { FocusAnchor } from './useFocusAnchor.ts'
import { PHONE_QUERY, useMediaQuery } from './useMedia.ts'
import { useSettingsHere } from './useSettingsHere.ts'

const AboutBuild = lazyPage(async () => (await import('../help/HelpAbout.tsx')).AboutBuild)
const BugReportsSection = lazyPage(async () => (await import('./BugReportsSection.tsx')).BugReportsSection)
const ReportProblem = lazyPage(async () => (await import('./BugReportsSection.tsx')).ReportProblem)
const DeveloperSection = lazyPage(async () => (await import('./DeveloperSection.tsx')).DeveloperSection)
const MediaRetentionSection = lazyPage(async () => (await import('./MediaRetentionSection.tsx')).MediaRetentionSection)
const MemoryFoldersSection = lazyPage(async () => (await import('./MemoryFoldersSection.tsx')).MemoryFoldersSection)
const OtherAgentsSection = lazyPage(async () => (await import('./OtherAgentsSection.tsx')).OtherAgentsSection)
const ShortcutsSection = lazyPage(async () => (await import('./ShortcutsSection.tsx')).ShortcutsSection)
const AccountSection = lazyPage(async () => (await import('./sections.tsx')).AccountSection)
const AppearanceSection = lazyPage(async () => (await import('./sections.tsx')).AppearanceSection)
const ApprovalsSection = lazyPage(async () => (await import('./sections.tsx')).ApprovalsSection)
const NotificationsSection = lazyPage(async () => (await import('./sections.tsx')).NotificationsSection)
const ThisMac = lazyPanel(async () => (await import('./thismac/ThisMac.tsx')).ThisMac)

const AgentForm = lazyPage(async () => (await import('../agent-config/AgentSettingsSection.tsx')).AgentSettingsSection)
const Workers = lazyPage(
  async () => (await import('../thread-sessions/ThreadSessionsSection.tsx')).ThreadSessionsSection,
)
const Limits = lazyPage(async () => (await import('../thread-sessions/ThreadSessionsSection.tsx')).WorkerLimits)
const Wording = lazyPage(async () => (await import('../integrations/WorkWording.tsx')).WorkWording)
const Apps = lazyPage(async () => (await import('../integrations/IntegrationsHub.tsx')).IntegrationsHub)
const Health = lazyPage(async () => (await import('../health/HealthScreen.tsx')).HealthScreen)
const ToolApprovals = lazyPage(
  async () => (await import('../health/HealthScreen.tsx')).ToolApprovals,
  <span className="late" />,
)

/** A setting picked in the search is on the list: an app's page or the steps to add one, open at that moment, make way for it. */
function Integrations() {
  const { hash, key } = useLocation()
  return <Apps key={hash ? key : 'open'} />
}

const groupedPanels: Record<string, ComponentType<SettingsSectionProps>> = {
  account: AccountSection,
  names: (p) => <AgentForm {...p} page="names" />,
  agent: (p) => <AgentForm {...p} page="agent" />,
  'thread-sessions': Workers,
  'other-agents': OtherAgentsSection,
  integrations: Integrations,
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
  'connection-keys': lazyPage(async () => (await import('../integrations/ConnectionPanel.tsx')).ConnectionKeys),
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

/** The list (w-64) and beside it a page of 20 rem, the least that breaks no words. */
const TWO_COLUMNS_REM = 36

/** Whether the list stands beside the page, on a computer. Large text or a small window leaves room for one of them, as on a phone.
 *  null: not measured yet. */
function useTwoColumns(root: HTMLElement | null): boolean | null {
  const [width, setWidth] = useState<number | null>(null)
  const rem = (16 * TEXT_SIZE_PERCENT[useTextSize()]) / 100
  useLayoutEffect(() => {
    if (!root) return
    const measure = () => setWidth(root.getBoundingClientRect().width)
    measure()
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    sizes?.observe(root)
    return () => sizes?.disconnect()
  }, [root])
  // 0: a page that is not laid out (a test)
  return width === null ? null : width === 0 || width >= TWO_COLUMNS_REM * rem
}

const has = (ids: readonly string[], id: string | undefined) => id !== undefined && ids.includes(id)

export function SettingsScreen() {
  const { section } = useParams()
  const nav = useNavigate()
  const wide = useMediaQuery('(min-width: 768px)')
  const phone = useMediaQuery(PHONE_QUERY)
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const room = useTwoColumns(root)
  const folded = wide && room === false
  const beside = wide && !folded
  // Shortcuts are for a keyboard: the phone does not list them.
  const sections = useSections().filter((s) => s.id !== 'shortcuts' || wide)
  const block = useWriteBlock()
  const agentUnsaved = useAgentUnsaved()
  const { search, hash, key } = useLocation()
  const params = new URLSearchParams(search)
  const { available, thisMac } = useSettingsHere()
  const groups = settingsGroups(thisMac)
  const group = groups.find((g) => g.id === section)
  const oldSection = section === 'connection' ? 'health' : section
  const oldGroup = SETTINGS_GROUPS.find((g) => has(g.sections, oldSection))
  const activeId = params.get('section') ?? group?.sections[0]
  const active = sections.find((s) => s.id === activeId)
  const Component = groupedPanels[activeId ?? ''] ?? active?.Component
  const synced =
    WRITES_SYNCED_CONFIG.includes(activeId ?? '') || ['names', 'limits', 'work-wording'].includes(activeId ?? '')

  // a row of tabs that is longer than the page: the one that is open is in sight
  const tabs = useRef<HTMLElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: another tab, or another width
  useLayoutEffect(() => {
    tabs.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId, folded])

  if (!group && section) {
    if (section === 'help') return <Navigate to={HELP_PATH} replace />
    // This Mac's pages are drawn by one part (ThisMac), so they are not among the sections
    const known = (oldGroup?.id === 'this-mac' && thisMac) || sections.some((s) => s.id === oldSection)
    if (!oldSection || !oldGroup || !known) return <Navigate to="/settings" replace />
    // an old bookmark lands on the grouped panel that now owns that section's controls
    params.set('section', oldSection)
    return <Navigate to={`/settings/${oldGroup.id}?${params}${hash}`} replace />
  }
  if (group && (!has(group.sections, activeId) || (activeId === 'shortcuts' && !wide)))
    return <Navigate to={`/settings/${group.id}`} replace />
  if (activeId === 'help') return <Navigate to={HELP_PATH} replace />
  if (beside && room !== null && !section) return <Navigate to="/settings/account-devices" replace />

  const titleOf = (g: (typeof SETTINGS_GROUPS)[number]) => groupTitle(g, phone)
  const nameOf = (id: string | undefined) => SECTION_TITLES[id as SectionId]
  const links: readonly SectionId[] = group?.sections.filter(available) ?? []
  // On a phone a single link to the page already open is left out, and so is a group title that only repeats the page's own.
  const showLinks = !(phone && links.length === 1 && links[0] === activeId)

  const list = (
    <nav
      aria-label="Settings sections"
      className={cn(
        'flex flex-col',
        beside
          ? 'min-h-0 w-64 shrink-0 overflow-y-auto gap-0.5 border-r border-line p-2'
          : 'min-h-0 min-w-0 flex-1 overflow-y-auto p-4',
      )}
    >
      <SettingsSearch>
        <div
          className={cn(
            'flex flex-col',
            !beside && 'incised shrink-0 divide-y divide-line overflow-hidden rounded-card bg-surface p-1',
          )}
        >
          {groups.map((s) => {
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
                  s.id === group?.id && beside ? 'bg-surface-2 font-semibold' : '',
                )}
              >
                <Icon width={20} height={20} className="shrink-0 text-text-2" />
                <span className="min-w-0 flex-1">
                  {titleOf(s)}
                  <span className="block text-xs font-normal text-pretty text-text-2">{groupTask(s, thisMac)}</span>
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
        {/* a phone's menu is short: this one lives here */}
        {!wide && (
          <div className="incised mt-4 flex shrink-0 flex-col divide-y divide-line overflow-hidden rounded-card bg-surface p-1">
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
      </SettingsSearch>
    </nav>
  )

  const head = group && (
    <>
      {!folded && (showLinks || titleOf(group) !== nameOf(activeId)) && (
        <h2 className={cn('m-0 font-display text-xl font-semibold', !showLinks && 'mb-3')}>{titleOf(group)}</h2>
      )}
      {showLinks && (
        <nav
          ref={tabs}
          aria-label={titleOf(group)}
          className={cn(
            'my-3 flex gap-2 border-b border-line pb-3',
            // the Mac's part needs the height, so its tabs stay in one row (the padding is for the focus ring)
            group.id === 'this-mac' ? '-mx-1 overflow-x-auto px-1 pt-1' : 'flex-wrap',
          )}
        >
          {links.map((id) => (
            <Link
              key={id}
              aria-current={activeId === id ? 'page' : undefined}
              className={cn(
                'inline-flex min-h-11 items-center rounded-button px-3 text-sm',
                group.id === 'this-mac' && 'shrink-0',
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
  )

  const body = (
    <div className="mx-auto w-full max-w-2xl p-4 text-pretty" data-testid="settings-body">
      {head}
      {Component && (
        <>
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
          <FocusAnchor hash={hash} visit={`${key}/${section}/${params.get('section')}`} />
        </>
      )}
    </div>
  )

  return (
    <div ref={setRoot} className="flex h-full min-h-0 flex-col">
      <div className="top-band">
        <header className="flex items-center gap-1 px-2 pt-[env(safe-area-inset-top)]">
          {section && (
            <button
              type="button"
              aria-label="Back to settings"
              onClick={() => nav(beside ? '/' : '/settings')}
              className={cn('grid size-11 place-items-center', beside && 'md:hidden')}
            >
              <IconBack />
            </button>
          )}
          <h1 className="m-0 flex-1 py-3.5 pl-2 font-display text-2xl font-semibold">
            {folded && group ? titleOf(group) : 'Settings'}
          </h1>
          <BugHeaderButton />
        </header>
        <Meander />
      </div>
      <Banners />
      <div className="flex min-h-0 flex-1">
        {beside || !section ? list : null}
        {group?.id === 'this-mac' ? (
          <ThisMac
            tab={activeId?.slice('mac-'.length) as MacSettingsTabId}
            head={head}
            row={hash.slice('#mac-'.length) || undefined}
            visit={key}
          />
        ) : beside || section ? (
          <ScrollRegion label="Settings content" className="min-h-0 flex-1 overflow-y-auto">
            {body}
          </ScrollRegion>
        ) : null}
      </div>
    </div>
  )
}
