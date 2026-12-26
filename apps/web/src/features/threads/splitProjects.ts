// Which threads are the agent's own and which are projects, for every thread list (projectGroups.tsx draws the two).
import { projectOf, type ThreadT } from '@talos-app/protocol'
import type { ThreadGroup } from './subThreads.ts'

/** The agent's own threads, and the projects; each in the order given. */
export function splitProjects<T extends Pick<ThreadT, 'parent_id' | 'session_opts'>>(
  threads: readonly T[],
): { agents: T[]; projects: T[] } {
  return {
    agents: threads.filter((t) => !projectOf(t)),
    projects: threads.filter((t) => projectOf(t)),
  }
}

/** The groups of a list, by the kind of the thread at the top of each. */
export function splitProjectGroups(groups: readonly ThreadGroup<ThreadT>[]) {
  return {
    agents: groups.filter((g) => !projectOf(g.thread)),
    projects: groups.filter((g) => projectOf(g.thread)),
  }
}
