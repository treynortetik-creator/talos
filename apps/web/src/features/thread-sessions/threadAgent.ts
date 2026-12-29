// Who answers a thread, for the screens: the agents the Mac offers for a new one, and what a thread of another agent than Claude shows.
// Parts are left out by the flags of the Mac's list (protocol thread-agent.ts), never by an agent's name.
import {
  type AgentModelT,
  CLAUDE_AGENT,
  type OfferedAgentT,
  otherAgent,
  type ThreadT,
  threadSessionsAllowed,
  UNREADABLE_AGENT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { useCallback, useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useThreadSessionsSupported, useWorkersStatus } from './store.ts'

/** An agent that is not on the Mac's list (its name is not known here, or no list came yet): its own word, and none of Claude's parts. */
const unlisted = (id: string): OfferedAgentT => ({
  id,
  name: id === UNREADABLE_AGENT ? 'Another agent' : id.charAt(0).toUpperCase() + id.slice(1),
  ready: false,
  commands: false,
  limits: false,
  terminal: false,
  jobs: false,
  agent_folder: false,
  models: [],
})

/** The agent of a thread when it is not Claude; undefined: Claude, and nothing changes. */
export function threadAgentOf(
  thread: Pick<ThreadT, 'agent' | 'parent_id'> | undefined,
  status: Pick<WorkersStatusT, 'agents'> | undefined,
): OfferedAgentT | undefined {
  const id = otherAgent(thread)
  return id === undefined ? undefined : (status?.agents?.find((a) => a.id === id) ?? unlisted(id))
}

export function useThreadAgent(threadId: string | undefined): OfferedAgentT | undefined {
  const thread = useTalos((s) => (threadId ? s.threads.find((t) => t.id === threadId) : undefined))
  const status = useWorkersStatus()
  return useMemo(() => threadAgentOf(thread, status), [thread, status])
}

/** The name to say for who answers this thread: the other agent's, else the owner's own name for their agent. */
export function useAnswererName(threadId: string): string {
  const own = useTalos((s) => s.config?.agent.name ?? 'Talos')
  return useThreadAgent(threadId)?.name ?? own
}

/** The same name for any thread, to be asked per row. */
export function useAnswererNames(): (threadId: string) => string {
  const own = useTalos((s) => s.config?.agent.name ?? 'Talos')
  const threads = useTalos((s) => s.threads)
  const status = useWorkersStatus()
  return useCallback(
    (threadId) =>
      threadAgentOf(
        threads.find((t) => t.id === threadId),
        status,
      )?.name ?? own,
    [own, threads, status],
  )
}

/** The agents a new thread can have now; empty while there is nothing to choose. */
export function useReadyAgents(): readonly OfferedAgentT[] {
  const agents = useWorkersStatus()?.agents
  return useMemo(() => {
    const ready = agents?.filter((a) => a.ready) ?? []
    return ready.length > 1 && ready.some((a) => a.id === CLAUDE_AGENT) ? ready : []
  }, [agents])
}

/** The model in use: the one chosen, else the agent's default. A chosen one that is no longer on the list is none of them. */
export const agentModel = (agent: OfferedAgentT, chosen: string | undefined): AgentModelT | undefined =>
  agent.models.find((m) => (chosen && chosen !== 'inherit' ? m.id === chosen : m.default))

/** Whether a thread can have a Claude model of its own: that takes an agent of the thread's own, which this Mac must run and the owner allow. */
export function useClaudeModelsHere(): boolean {
  const supported = useThreadSessionsSupported(useWorkersStatus())
  return useTalos((s) => !!s.config && threadSessionsAllowed(s.config)) && supported
}
