// Whose thread is it? Claude is never started in a thread of another agent, whatever else is switched, lost or unreadable. Two places say
// so: the owner's own settings file on the Mac (desktop.json, `thread_agents`), and the record of who answered there last
// (sdk-workers.json). A thread stays the other agent's when its line in the settings is gone; only the word `claude` there gives it back.
// Settings that cannot be read never stop a thread that neither names another agent nor was answered by one: it is Claude's.
import { statSync } from 'node:fs'
import type { WorkerThread } from '@talos-app/protocol'
import { readDesktopSettings } from '../app-managed.ts'
import { workerRuntime } from '../sdk-thread/default-runtime.ts'
import { readSdkWorkersRaw } from '../sdk-thread/store.ts'

export const AGENT_UNREAD_LINE = 'Talos could not read which agent answers in this thread, so it did not start.'

/** Nobody is signed in to the agent any more. It is never Claude instead. */
export const notSignedInLine = (name: string): string =>
  `You’re not signed in to ${name} on your Mac any more, so nobody answered. Sign in in Settings, Other agents, then write here again.`

/** Beside the threads, `thread_agents` once held a list of agents to offer. A sign-in decides that now, and the list says nothing. */
const FORMER_LIST = 'offer'

/** What the settings say for one thread: an agent's name, null for nothing, undefined when it cannot be read. */
export type SaidAgent = string | null | undefined

function missing(path: string): boolean {
  try {
    statSync(path)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** The owner's choices, read once. No path (a home the Mac app does not run) and no file: nothing is said for any thread. */
function choices(desktop: string | undefined): (thread: string) => SaidAgent {
  if (!desktop) return () => null
  const settings = readDesktopSettings(desktop)
  if (!settings) return missing(desktop) ? () => null : () => undefined
  const map = settings.threadAgents
  if (map === null) return () => undefined
  return (thread) => {
    if (!map || !Object.hasOwn(map, thread)) return null
    const said = map[thread]
    if (thread === FORMER_LIST && Array.isArray(said)) return null
    return typeof said === 'string' ? said : '' // there, but no name: no agent is called that, so nothing starts
  }
}

/** The owner's choice for a thread, read fresh. */
export const saidAgent = (desktop: string | undefined, thread: string): SaidAgent => choices(desktop)(thread)

export type Whose = 'claude' | 'other'

/** Whose each thread is, from one reading of the files. */
export function whoseThreads(home: string, desktop: string | undefined): (thread: string) => Whose {
  const said = choices(desktop)
  let records: ReturnType<typeof readSdkWorkersRaw>['threads'] | null = null
  return (thread) => {
    const name = said(thread)
    if (name === 'claude') return 'claude'
    if (typeof name === 'string') return 'other'
    records ??= readSdkWorkersRaw(home).threads ?? {}
    const record = records[thread]
    return typeof record?.sdk_agent === 'string' && record.sdk_agent !== '' ? 'other' : 'claude'
  }
}

/** A pane is Claude's alone: a thread of another agent that config.json gives one stays the runner's, which starts nothing and says so. */
export function outOfPanes(threads: WorkerThread[], whose: (thread: string) => Whose): WorkerThread[] {
  return threads.map((t) =>
    workerRuntime(t) === 'sdk' || whose(t.id) !== 'other' ? t : { ...t, runtime: 'sdk', inPane: true },
  )
}
