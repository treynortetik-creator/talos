// The store reads behind the thread Overview page.
import type { MessageT, ScheduleT, ThreadT } from '@talos-app/protocol'
import { isSdkMainState, leadThreadFor, otherAgent, ownValue, projectOf } from '@talos-app/protocol'
import { useMemo } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../../lib/client.ts'
import { useShownThread } from '../../../lib/threadWindow.ts'
import { useSchedTime } from '../../schedules/shared.tsx'
import { useSessionController } from '../../session/store.ts'
import { useThreadAgent } from '../../thread-sessions/threadAgent.ts'
import { ago, schedulesCount, threadApprovalWords, threadJobs } from './data.ts'

const NO_MESSAGES: readonly MessageT[] = []

export function useThreadMessages(id: string): readonly MessageT[] {
  useShownThread(id)
  return useTalos((s) => ownValue(s.messages, id)) ?? NO_MESSAGES
}

/** This thread's schedules, and the scheduler's clock for them. `known` is false until a list has come. */
export function useThreadJobs(id: string) {
  const snap = useTalos((s) => s.schedules.snapshot)
  const defaultThread = useTalos((s) => s.config?.default_thread ?? 'general')
  const jobs = useMemo(() => threadJobs(snap, id, defaultThread), [snap, id, defaultThread])
  const t = useSchedTime(snap?.health ?? null)
  return { jobs: jobs as readonly ScheduleT[], snap, t, known: snap !== null }
}

/** The header's pieces, in reading order; one that is unknown is left out. */
export function useSummary(thread: ThreadT): string[] {
  const ctl = useSessionController()
  // the thread whose agent answers this one: itself, its parent, or none (Main)
  const lead = useTalos((s) => (s.config ? leadThreadFor(s.config, thread.id) : undefined))
  const running = useStore(ctl.store, (s) => (lead ? s.threadStates[lead] : s.state))
  const messages = useThreadMessages(thread.id)
  const { jobs, known, t } = useThreadJobs(thread.id)
  const jobsHere = useThreadAgent(thread.id)?.jobs ?? true
  const main = useStore(ctl.store, (s) => s.state)
  // a record of its own: only a Main without a window says its mode to the threads (bridge no-card.ts)
  const free = isSdkMainState(main) && !!projectOf(thread) && !otherAgent(thread)
  const mode = threadApprovalWords(running?.permission_mode, main?.permission_mode, free)
  const last = [...messages].reverse().find((m) => m.author === 'owner' || m.author === 'agent')
  const active = last ? ago(last.created_at, t.now) : ''
  return [
    mode ?? '',
    known && jobsHere ? schedulesCount(jobs.length) : '',
    active ? `last active ${active}` : '',
  ].filter(Boolean)
}
