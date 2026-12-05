// The store reads behind the thread Overview page.
import type { MessageT, ScheduleT, ThreadT } from '@talos-app/protocol'
import { ownValue } from '@talos-app/protocol'
import { useMemo } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../../lib/client.ts'
import { useSchedTime } from '../../schedules/shared.tsx'
import { useSessionController } from '../../session/store.ts'
import { useThreadSessionView } from '../../thread-sessions/store.ts'
import { ago, approvalWords, schedulesCount, threadJobs } from './data.ts'

const NO_MESSAGES: readonly MessageT[] = []

export function useThreadMessages(id: string): readonly MessageT[] {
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
  const view = useThreadSessionView(thread.id)
  const ctl = useSessionController()
  const running = useStore(ctl.store, (s) => (view.dedicated ? s.threadStates[thread.id] : s.state))
  const messages = useThreadMessages(thread.id)
  const { jobs, known, t } = useThreadJobs(thread.id)
  const configured = thread.session_opts?.model
  const model =
    running?.model?.display ?? running?.model?.id ?? (configured && configured !== 'inherit' ? configured : '')
  const mode = approvalWords(running?.permission_mode)
  const last = [...messages].reverse().find((m) => m.author === 'owner' || m.author === 'agent')
  const active = last ? ago(last.created_at, t.now) : ''
  return [model, mode ?? '', known ? schedulesCount(jobs.length) : '', active ? `last active ${active}` : ''].filter(
    Boolean,
  )
}
