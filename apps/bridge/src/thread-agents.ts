// Which agents this Mac offers for a thread, and which one a start uses. Rules: an agent is offered while its owner is signed in to it here
// (Settings, Other agents); with no sign-in there is Claude alone and nobody is asked. The name saved with a thread counts only while it is
// offered; otherwise the thread starts nothing and says so, never Claude instead.
import { type AgentModelT, type OfferedAgentT, otherAgent, type SupportedModelT } from '@talos-app/protocol'
import { AGENTS, agentName, type SaidAgent, saidAgent } from './other-agents/agents.ts'
import { AGENT_UNREAD_LINE, notSignedInLine } from './other-agents/whose.ts'

/** Which of Claude's own parts an agent's threads have, for the screens. Its name is its driver's. An agent with no row is not offered. */
const SHOWN: Readonly<Record<string, Omit<OfferedAgentT, 'id' | 'name' | 'ready' | 'models'>>> = {
  chatgpt: { commands: false, limits: false, terminal: false, jobs: false, agent_folder: true },
  // gemini/driver.ts keeps it in its thread's folder, whatever a project's settings say
  gemini: { commands: false, limits: false, terminal: false, jobs: false, agent_folder: false },
  // held as Gemini is (grok/fence.ts); offered only where the owner's switch is on (grok/account.ts)
  grok: { commands: false, limits: false, terminal: false, jobs: false, agent_folder: false },
}
const CLAUDE: Omit<OfferedAgentT, 'models'> = {
  id: 'claude',
  name: 'Claude',
  ready: true,
  commands: true,
  limits: true,
  terminal: true,
  jobs: true,
  agent_folder: true,
}

/** The agents besides Claude the owner is signed in to on this Mac, read fresh; null: that cannot be read. */
export function offeredAgents(talosHome: string): string[] | null {
  const said = AGENTS.filter((a) => Object.hasOwn(SHOWN, a.id)).map((a) => ({ id: a.id, now: a.signedIn(talosHome) }))
  return said.some((a) => a.now === null) ? null : said.filter((a) => a.now === 'in').map((a) => a.id)
}

/** What an agent's driver says of its models: the list it has now, read again at every look (it waits for nothing). No list: nothing to choose. */
const modelsOf = (id: string): AgentModelT[] => [...(AGENTS.find((a) => a.id === id)?.models() ?? [])]

/** "Opus 5.6" or `claude-opus-5-6`: the family and its number. */
function familyOf(name: string): { family: string; version: number } | undefined {
  const m = /^(?:claude-)?([a-z]+)[- ](\d{1,2})(?:[-.](\d{1,2}))?(?:-\d{8})?$/i.exec(name.replace(/\[[^\]]*\]$/, ''))
  return m?.[1] ? { family: m[1].toLowerCase(), version: Number(m[2]) * 100 + Number(m[3] ?? 0) } : undefined
}

/**
 * Claude's models for the list: all the installed Claude Code offers (supported-models.ts). The newest of a family goes by the family's name,
 * the others are older and keep their number. `running`: the model Main runs, which a new thread has when nobody chose.
 */
export function claudeModels(supported: readonly SupportedModelT[], running: string | undefined): AgentModelT[] {
  const rows = supported.map((m) => ({ m, v: familyOf(m.label) }))
  const now = running === undefined ? undefined : familyOf(running)
  return rows.map(({ m, v }) => {
    const older = v !== undefined && rows.some((r) => r.v?.family === v.family && r.v.version > v.version)
    return {
      id: m.value,
      name: v && !older ? m.label.replace(/ .*$/, '') : m.label,
      ...(m.line ? { line: m.line } : {}),
      default: now ? v?.family === now.family && v.version === now.version : m.value === running,
      older,
    }
  })
}

/** The list the app gets; undefined: Claude alone. An agent that is no longer offered stays on it, not ready, while a thread has it. */
export function agentList(
  talosHome: string,
  threads: readonly { agent?: string | undefined }[],
  claude: () => AgentModelT[],
): OfferedAgentT[] | undefined {
  const offered = offeredAgents(talosHome) ?? []
  const used = new Set(threads.map((t) => otherAgent(t)))
  const others = Object.entries(SHOWN)
    .filter(([id]) => offered.includes(id) || used.has(id))
    .map(([id, shown]) => ({ id, name: agentName(id), ...shown, ready: offered.includes(id), models: modelsOf(id) }))
  return others.length > 0 ? [{ ...CLAUDE, models: claude() }, ...others] : undefined
}

/** Who answers a start: the name saved with the thread, else what the Mac app's settings file (`desktop`) says for it. */
export function whoAnswers(
  talosHome: string,
  desktop: string | undefined,
  thread: string,
  saved: string | undefined,
): SaidAgent | { refused: string } {
  if (saved === undefined) return saidAgent(desktop, thread)
  if (!Object.hasOwn(SHOWN, saved)) return saved // a name this build does not know: chooseAgent refuses it
  const offered = offeredAgents(talosHome)
  if (!offered) return { refused: AGENT_UNREAD_LINE }
  return offered.includes(saved) ? saved : { refused: notSignedInLine(agentName(saved)) }
}
