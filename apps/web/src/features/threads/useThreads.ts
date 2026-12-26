import type { ThreadT } from '@talos-app/protocol'
import { useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useQuietThreadIds } from './quietThreads.ts'
import { splitProjects } from './splitProjects.ts'
import { inDrawnOrder } from './subThreads.ts'

/**
 * Whether a list shows this thread. The Inbox has no row (the owner, 2026-12-24): its list opens from Settings, Integrations,
 * and from its notifications. Only somebody who made it their main thread still needs the row.
 */
export const hasRow = (t: Pick<ThreadT, 'id' | 'archived'>, main: string | undefined): boolean =>
  !t.archived && (t.id !== 'inbox' || main === 'inbox')

/** The threads a list shows, in config order, each parent followed by its sub-threads, the projects after the agent's own, the quiet ones last (the order every list draws). */
export function useVisibleThreads(): ThreadT[] {
  const threads = useTalos((s) => s.threads)
  const main = useTalos((s) => s.config?.default_thread)
  const quiet = useQuietThreadIds()
  return useMemo(() => {
    const drawn = inDrawnOrder(threads.filter((t) => hasRow(t, main)).sort((a, b) => a.order - b.order))
    const { agents, projects } = splitProjects(drawn.filter((t) => !quiet.has(t.id)))
    return [...agents, ...projects, ...drawn.filter((t) => quiet.has(t.id))]
  }, [threads, quiet, main])
}

/** A thread's name as the owner set it; its id only when the thread is not in the list. */
export function useThreadName(id: string | undefined): string {
  return useTalos((s) => (id ? (s.threads.find((t) => t.id === id)?.name ?? id) : ''))
}

export function useAgentName(): string {
  return useTalos((s) => s.config?.agent.name ?? 'Talos')
}
