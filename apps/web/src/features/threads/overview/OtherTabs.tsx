// The smaller tabs of the thread Overview page: Instructions, Tools, Schedules, Memory and Activity.
import {
  AGENTS_MD_FEATURE,
  effectiveSessionOpts,
  nyxOpenUrl,
  parentThread,
  type ThreadT,
  threadSessionMode,
} from '@talos-app/protocol'
import { useMemo, useState } from 'react'
import { useTalos, useTalosClient } from '../../../lib/client.ts'
import { useFeature } from '../../../lib/v2Client.ts'
import { Button, Switch } from '../../../ui/index.ts'
import { Link } from '../../../ui/link.tsx'
import { threadFolderPath, useFeaturesKnown, useThreadFilesOn } from '../../files/threadFilesLink.ts'
import { GroupSection } from '../../schedules/GroupList.tsx'
import { groupByThread, type OrgGroup, organize, runnerOf } from '../../schedules/logic.ts'
import { Notice } from '../../schedules/shared.tsx'
import { Instructions, type InstructionsDraft } from '../../thread-sessions/Instructions.tsx'
import { McpAllow } from '../../thread-sessions/McpAllow.tsx'
import { saveSessionOpts } from '../../thread-sessions/OwnSession.tsx'
import { useThreadSessionsSupported, useThreadSessionView, useWorkersStatus } from '../../thread-sessions/store.ts'
import { TopicField } from '../manage/ThreadFields.tsx'
import type { ThreadForm } from '../manage/useThreadForm.ts'
import { useThreadPatch } from '../manage/useThreadPatch.ts'
import { useAgentName } from '../useThreads.ts'
import { ActivityList } from './ActivityList.tsx'
import { Panel } from './Card.tsx'
import { recentActivity } from './data.ts'
import { useThreadJobs, useThreadMessages } from './useOverview.ts'

const note = 'm-0 text-text-2'

/** The topic the agent routes by, and the thread's AGENTS.md (a thread with its own session). */
export function InstructionsTab({
  thread,
  form,
  agentsMd,
}: {
  thread: ThreadT
  form: ThreadForm
  agentsMd: InstructionsDraft
}) {
  const am = useTalosClient().agentsMd
  const agent = useAgentName()
  const on = useFeature(AGENTS_MD_FEATURE) !== 'off'
  const view = useThreadSessionView(thread.id)
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      {form.rich && !form.system && (
        <Panel title="Topic">
          <div className="flex flex-col gap-3">
            <TopicField form={form} />
            <SaveRow form={form} />
          </div>
        </Panel>
      )}
      {view.dedicated ? (
        am && on ? (
          <Instructions thread={thread} kept={agentsMd} />
        ) : (
          <p className={note} data-testid="instructions-needs-mac">
            Update Talos on your Mac to edit this thread's instructions here.
          </p>
        )
      ) : (
        <Panel title="Instructions">
          <p className={note} data-testid="instructions-needs-session">
            {view.offered
              ? 'Instructions (AGENTS.md) need the thread\u2019s own agent. Turn on "Its own agent" in the Settings tab.'
              : `${agent} answers this thread, and the thread has no AGENTS.md of its own.`}
          </p>
        </Panel>
      )}
    </div>
  )
}

export function SaveRow({ form }: { form: ThreadForm }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        disabled={!form.macOnline || form.busy || (!form.system && !form.nameOk)}
        onClick={() => void form.save()}
      >
        Save
      </Button>
      {form.dirty && (
        <span className="text-xs text-text-2" data-testid="unsaved">
          Not saved yet
        </span>
      )}
      {!form.macOnline && <span className="text-xs text-text-2">Changes need your Mac online.</span>}
      {form.err && (
        <p role="alert" className="m-0 text-sm text-danger">
          {form.err}
        </p>
      )}
    </div>
  )
}

/** The tools a thread's own agent may use; a thread answered by the main agent uses that agent's. */
export function ToolsTab({ thread }: { thread: ThreadT }) {
  const view = useThreadSessionView(thread.id)
  const config = useTalos((s) => s.config)
  const agent = useAgentName()
  const { macOnline, busy, apply, err } = useThreadPatch()
  if (!view.dedicated)
    return (
      <Panel title="Tools">
        <p className={note}>
          Uses {agent}'s tools.{' '}
          {view.offered ? 'Give this thread its own agent in the Settings tab to limit which tools it may use. ' : ''}
          <Link to="/settings/advanced?section=session" className="text-accent-text underline">
            Settings › Advanced › Models and tools
          </Link>{' '}
          lists them.
        </p>
      </Panel>
    )
  const opts = thread.session_opts
  const inherited = (() => {
    if (!config) return undefined
    const eff = effectiveSessionOpts(config, thread.id)
    const parent = parentThread(config, thread.id)
    const own = opts?.mcp_allow === undefined
    if (own && eff.mcp_allow !== undefined && eff.inherited.includes('mcp_allow') && parent)
      return { from: parent.name, list: eff.mcp_allow }
    if (!own && parent && eff.dropped) return { from: parent.name, list: eff.mcp_allow ?? [], dropped: eff.dropped }
    return undefined
  })()
  return (
    <Panel title="Tools" className="max-w-2xl">
      <McpAllow
        inherited={inherited}
        value={opts?.mcp_allow}
        locked={!macOnline || busy}
        onChange={(next) =>
          next === undefined
            ? saveSessionOpts(apply, thread.id, {}, 'mcp_allow')
            : saveSessionOpts(apply, thread.id, { mcp_allow: next })
        }
      />
      <p className="m-0 pt-1 text-xs text-text-2">
        Saving restarts this thread’s agent when it finishes its current reply.
      </p>
      {err && (
        <p role="alert" className="m-0 pt-1 text-xs text-danger">
          {err}
        </p>
      )}
    </Panel>
  )
}

/** This thread's jobs, in the Schedules screen's own group and rows. */
export function SchedulesTab({ thread }: { thread: ThreadT }) {
  const { jobs, snap, t } = useThreadJobs(thread.id)
  const [notice, setNotice] = useState<string | null>(null)
  const agent = useAgentName()
  const config = useTalos((s) => s.config)
  const threads = useTalos((s) => s.threads)
  const workers = useWorkersStatus()
  const supported = useThreadSessionsSupported(workers)
  const groups = useMemo(() => {
    if (!snap || jobs.length === 0) return []
    const dedicated = config ? threadSessionMode(config, thread.id) === 'dedicated' : false
    const byThread = groupByThread({ ...snap, schedules: [...jobs] }, t.now, {
      threads,
      agent,
      defaultThread: config?.default_thread ?? 'general',
      runner: (id) =>
        id === null
          ? 'main'
          : runnerOf({ dedicated, supported, worker: workers?.threads.find((w) => w.thread_id === id) }),
    })
    return organize(byThread, { nowMs: t.now, health: snap.health, filters: new Set(), query: '' })
  }, [snap, jobs, config, threads, agent, workers, supported, t.now, thread.id])
  return (
    <div className="flex flex-col gap-3">
      {groups.length === 0 ? (
        <p className={note}>{snap ? 'This thread has no scheduled jobs.' : 'Schedules are not loaded yet.'}</p>
      ) : (
        groups.map((g) => <OpenGroup key={g.key} g={g} when={t.when} onNotice={setNotice} />)
      )}
      <p className="m-0 text-sm">
        <Link to="/schedules" className="text-accent-text underline">
          All schedules
        </Link>{' '}
        <span className="text-text-2">(New schedules start there, or ask the agent in this thread.)</span>
      </p>
      <Notice text={notice} onClose={() => setNotice(null)} />
    </div>
  )
}

function OpenGroup({
  g,
  when,
  onNotice,
}: {
  g: OrgGroup
  when: (iso: string) => string
  onNotice: (t: string) => void
}) {
  const [open, setOpen] = useState(true)
  return <GroupSection g={g} open={open} onOpen={setOpen} when={when} onNotice={onNotice} />
}

/** Where the agent keeps its memory, inside the agent folder (kit/CLAUDE.md). */
const MEMORY_DIR = 'memory'

export function MemoryTab({ thread }: { thread: ThreadT }) {
  const { dedicated } = useThreadSessionView(thread.id)
  const agent = useAgentName()
  const { macOnline, busy, apply, err } = useThreadPatch()
  const config = useTalos((s) => s.config)
  // The memory is in the agent folder. A thread with its own agent may work in another folder; the default thread never does.
  const home = dedicated ? (config?.default_thread ?? 'general') : thread.id
  const filesOn = useThreadFilesOn()
  const known = useFeaturesKnown()
  const nyx = config?.memory?.nyx_url
  const nyxConnected = Boolean(nyx && nyxOpenUrl(nyx))
  return (
    <Panel title="Memory" className="max-w-2xl">
      {dedicated ? (
        <>
          <div className="flex items-center justify-between gap-4">
            <label htmlFor="thread-memory">Use memory in this thread</label>
            <Switch
              id="thread-memory"
              checked={thread.session_opts?.memory !== false}
              disabled={!macOnline || busy}
              onCheckedChange={(memory) => void saveSessionOpts(apply, thread.id, { memory })}
            />
          </div>
          <p className={note}>
            This agent can read your shared notes, find notes by names you mention, and remember where it left off.
            Changes take full effect the next time it starts.
          </p>
          {err && (
            <p role="alert" className="text-danger">
              {err}
            </p>
          )}
        </>
      ) : (
        <p className={note}>{agent} answers this thread using its memory.</p>
      )}
      {known && !filesOn && (
        <p className={note} data-testid="memory-needs-mac">
          Update Talos on your Mac to see the agent's memory files here.
        </p>
      )}
      <p className="mt-2 flex flex-wrap gap-x-4">
        {(filesOn || !known) && (
          <Link to={threadFolderPath(home, MEMORY_DIR)} className="text-accent-text underline">
            Memory
          </Link>
        )}
        <Link to="/memory" className="text-accent-text underline">
          {nyxConnected ? 'Nyx' : 'Connect Nyx'}
        </Link>
      </p>
    </Panel>
  )
}

export function ActivityTab({ thread }: { thread: ThreadT }) {
  const messages = useThreadMessages(thread.id)
  const { jobs, t } = useThreadJobs(thread.id)
  return (
    <Panel title="Activity" className="max-w-3xl">
      <ActivityList
        testId="overview-activity"
        items={recentActivity(messages, jobs, 50)}
        now={t.now}
        empty="Nothing yet."
      />
    </Panel>
  )
}
