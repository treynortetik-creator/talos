// Which agent answers in a thread: Claude, or another one the owner named for it. The choice is made here, before anything of Claude's
// options is built, and it is made once per start. Rules: only the owner's own settings file on the Mac says it (desktop.json,
// `thread_agents`: thread id to agent name; no phone setting, tool or config.json key reaches it); no entry means Claude, but not in a
// thread another agent answered before (whose.ts); a name this build does not know starts nothing. A settings file that cannot be read stops
// only a thread another agent answered: the app saves another agent's name with the thread, so one with no name and no record is Claude's.

import { chatgpt } from '../chatgpt/driver.ts'
import { gemini } from '../gemini/driver.ts'
import { grok } from '../grok/driver.ts'
import type { AgentDriver } from './agent.ts'
import { AGENT_UNREAD_LINE, type SaidAgent, saidAgent } from './whose.ts'

export { type SaidAgent, saidAgent }

/** The agents this build has, besides Claude. */
export const AGENTS: readonly AgentDriver[] = [chatgpt, gemini, grok]

/**
 * The driver for a start, null for Claude, or the sentence that says why nothing starts. `recorded`: who answered in this thread last (null:
 * Claude, or nobody).
 */
export function chooseAgent(
  said: SaidAgent,
  recorded: string | null,
  agents: readonly AgentDriver[] = AGENTS,
): AgentDriver | null | { refused: string } {
  if (said === undefined) return recorded === null ? null : { refused: AGENT_UNREAD_LINE }
  if (said === 'claude') return null
  if (said === null) {
    if (recorded === null) return null
    const name = agentName(recorded)
    return { refused: `${name} answered in this thread and is not switched on for it anymore, so it did not start.` }
  }
  const found = agents.find((a) => a.id === said)
  return found ?? { refused: 'This Talos does not know the agent chosen for this thread, so it did not start.' }
}

/** The thread is set to a terminal, where only Claude can run. */
export const inPaneLine = (name: string): string =>
  `${name} answers in this thread, but it can’t run in a terminal, and this thread is set to one, so it did not start.`

/** The agent's name as the owner reads it, from its word in the thread's record (null: Claude). */
export const agentName = (id: string | null): string =>
  id === null ? 'Claude' : (AGENTS.find((a) => a.id === id)?.name ?? 'The agent')

/** Does the owner's choice name another agent than the one that runs now, or none that may? A choice that cannot be read changes nothing. */
export function agentChanged(said: SaidAgent | { refused: string }, running: string | null): boolean {
  if (typeof said === 'object' && said !== null) return said.refused !== AGENT_UNREAD_LINE
  return said !== undefined && (said === 'claude' ? null : said) !== running
}
