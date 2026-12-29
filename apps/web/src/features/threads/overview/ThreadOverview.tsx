// A thread's Overview page (`/t/:thread/overview`, owner's layout B): a header with the thread's icon, name and one summary
// line, then tabs. It is also where an existing thread's settings live (the Settings tab; the "..." menu and the thread
// rows open it). Everything shown comes from data the app already holds.

import { projectOf, type ThreadT } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { useTalos } from '../../../lib/client.ts'
import { useHoldUnsaved } from '../../../lib/useHoldUnsaved.ts'
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '../../../ui/index.ts'
import { Link } from '../../../ui/link.tsx'
import { Meander } from '../../../ui/Meander.tsx'
import { ScrollRegion } from '../../../ui/ScrollRegion.tsx'
import { ThreadIcon } from '../../../ui/ThreadIcon.tsx'
import { ProjectSettings } from '../../projects/ProjectSettings.tsx'
import { AgentMark } from '../../thread-sessions/AgentMark.tsx'
import { useInstructionsDraft } from '../../thread-sessions/Instructions.tsx'
import { useThreadAgent } from '../../thread-sessions/threadAgent.ts'
import { useThreadForm } from '../manage/useThreadForm.ts'
import { ThreadName } from '../ThreadName.tsx'
import { ActivityTab, InstructionsTab, MemoryTab, SchedulesTab, ToolsTab } from './OtherTabs.tsx'
import { OverviewTab } from './OverviewTab.tsx'
import { SettingsTab } from './SettingsTab.tsx'
import { useSummary } from './useOverview.ts'

export const OVERVIEW_TABS = [
  ['overview', 'Overview'],
  ['instructions', 'Instructions'],
  ['tools', 'Tools'],
  ['schedules', 'Schedules'],
  ['memory', 'Memory'],
  ['activity', 'Activity'],
  ['settings', 'Settings'],
] as const

export function ThreadOverviewScreen() {
  const { thread: id = '' } = useParams()
  const thread = useTalos((s) => s.threads.find((t) => t.id === id))
  const loaded = useTalos((s) => s.threads.length > 0)
  // Settings -> Notifications links here with ?settings=1: open the Settings tab, then drop the flag so Back or a refresh
  // does not reopen it.
  const [params, setParams] = useSearchParams()
  const [wanted, setWanted] = useState<{ n: number } | null>(null)
  useEffect(() => {
    // a cold open runs before the threads arrive: keep the flag until the page that reads it is there
    if (!thread || !params.has('settings')) return
    // every arrival of the flag tells the page to switch, whether it is a first open or a later gear for this or another thread
    if (params.get('settings') === '1') setWanted((w) => ({ n: (w?.n ?? 0) + 1 }))
    const next = new URLSearchParams(params)
    next.delete('settings')
    setParams(next, { replace: true })
  }, [params, setParams, thread])
  if (!thread)
    return (
      <p role="status" className="p-6 text-center text-text-2">
        {loaded ? (
          <>
            That thread is not here. <Link to="/threads">Threads</Link>
          </>
        ) : (
          'Loading…'
        )}
      </p>
    )
  const all = params.get('all') === '1'
  if (projectOf(thread) && !all) return <ProjectSettings key={thread.id} thread={thread} />
  return (
    <ThreadOverviewPage
      key={thread.id}
      thread={thread}
      settingsAsked={wanted?.n ?? 0}
      {...(all ? { tab: 'settings' } : {})}
    />
  )
}

export function ThreadOverviewPage({
  thread,
  tab: first,
  settingsAsked = 0,
}: {
  thread: ThreadT
  tab?: string
  /** Counts each time the Settings tab is asked for after the page opened. */
  settingsAsked?: number
}) {
  const nav = useNavigate()
  const summary = useSummary(thread)
  const other = useThreadAgent(thread.id)
  // the tools are Claude's and its plugins', the jobs are Claude's too
  const tabs = OVERVIEW_TABS.filter(
    ([v]) =>
      (!other || (v === 'tools' ? other.commands : v !== 'schedules' || other.jobs)) &&
      // what a project may look up is in its own settings
      (v !== 'memory' || !projectOf(thread)),
  )
  // one draft for the tabs that edit the thread's own fields (Instructions' topic, Settings): Save in either sends what changed
  const form = useThreadForm(thread)
  // held here because another tab unmounts the editor
  const agentsMd = useInstructionsDraft()
  // with another tab open no field shows these edits, so an update reload would take them unseen
  useHoldUnsaved(form.dirty || agentsMd.dirty)
  const [tab, setTab] = useState(first ?? 'overview')
  // only a request that arrives after this page mounted counts; the count a page starts with is an old one
  const seen = useRef(settingsAsked)
  useEffect(() => {
    if (settingsAsked === seen.current) return
    seen.current = settingsAsked
    setTab('settings')
  }, [settingsAsked])
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="thread-overview">
      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <div className="top-band">
          <header className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3">
            <ThreadIcon id={thread.id} icon={thread.icon} color={thread.color} size={56} framed />
            <div className="min-w-0 flex-1 basis-48">
              <h1 className="m-0 truncate font-display text-2xl font-semibold sm:text-3xl">
                <ThreadName thread={thread} />
              </h1>
              <AgentMark thread={thread} className="pt-1 text-sm" />
              <p className="m-0 pt-1 text-sm text-text-2" data-testid="overview-summary">
                {summary.join(' · ')}
              </p>
            </div>
            <Button onClick={() => nav(`/t/${encodeURIComponent(thread.id)}`)}>Open chat</Button>
          </header>
          <TabsList
            className="flex w-full max-w-full gap-0 overflow-x-auto overflow-y-hidden px-2"
            aria-label="Thread overview sections"
          >
            {tabs.map(([v, label]) => (
              <TabsTrigger key={v} value={v} className="mb-0 shrink-0 whitespace-nowrap px-4">
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          <Meander />
        </div>
        <ScrollRegion label={`${thread.name} overview`} className="min-h-0 flex-1 overflow-y-auto p-4 pb-8">
          <TabsContent value="overview">
            <OverviewTab thread={thread} />
          </TabsContent>
          <TabsContent value="instructions">
            <InstructionsTab thread={thread} form={form} agentsMd={agentsMd} />
          </TabsContent>
          <TabsContent value="tools">
            <ToolsTab thread={thread} />
          </TabsContent>
          <TabsContent value="schedules">
            <SchedulesTab thread={thread} />
          </TabsContent>
          <TabsContent value="memory">
            <MemoryTab thread={thread} />
          </TabsContent>
          <TabsContent value="activity">
            <ActivityTab thread={thread} />
          </TabsContent>
          <TabsContent value="settings">
            <SettingsTab thread={thread} form={form} />
          </TabsContent>
        </ScrollRegion>
      </Tabs>
    </div>
  )
}
