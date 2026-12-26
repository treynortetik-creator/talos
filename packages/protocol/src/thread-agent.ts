// Which agent answers a thread. `Thread.agent` is free text, saved when the thread is made and fixed afterwards; none means Claude. A name
// this build does not know stays a name: its thread starts nothing and says so, never Claude instead. What an agent is called and what the
// screens leave out for it comes from the Mac's own list (`workers.status.agents`), never from its name.
import { z } from 'zod'

export const THREAD_AGENT_MAX = 40
/** What the Mac accepts in a write. */
export const ThreadAgentStrict = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*$/)
  .max(THREAD_AGENT_MAX)
/** A value that is there but is no name: no agent is called this, so nothing answers. */
export const UNREADABLE_AGENT = '?'
/** As read: any text is kept as it is. Only an absent value is none. */
export const ThreadAgent = z
  .string()
  .min(1)
  .optional()
  .catch((ctx) => (ctx.input === undefined || ctx.input === null ? undefined : UNREADABLE_AGENT))

export const CLAUDE_AGENT = 'claude'

/** The agent saved with a thread when it is not Claude; undefined: Claude answers. The value may come straight from a file. */
export function otherAgent(t: { agent?: unknown; parent_id?: unknown } | null | undefined): string | undefined {
  const a = t?.agent
  if (a === undefined || a === null) return t && lostItsAgent(t) ? UNREADABLE_AGENT : undefined
  if (a === CLAUDE_AGENT) return undefined
  return typeof a === 'string' && a !== '' ? a : UNREADABLE_AGENT
}

/** Another agent is saved under a parent that is no thread (`settleAgentThreads`): a Talos that dropped the name still leaves that. */
const lostItsAgent = (t: { parent_id?: unknown }) =>
  t.parent_id === NO_CLAUDE_PARENT || t.parent_id === OTHER_AGENT_PROJECT_PARENT

/** One model of an agent, as the Mac says it. The app keeps no list of its own. */
export const AgentModel = z.object({
  /** What the Mac takes back (`session_opts.model`): the same grammar as WorkerModel. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,79}$/),
  /** Without its number while that is clear ("Sol"); an older one with it. */
  name: z.string().min(1).max(60),
  /** What it is good for, in a few plain words. */
  line: z.string().min(1).max(120).optional().catch(undefined),
  /** The one a thread gets when nobody chose. */
  default: z.boolean().catch(false).default(false),
  /** Shown behind "Older models". */
  older: z.boolean().catch(false).default(false),
})
export type AgentModelT = z.infer<typeof AgentModel>
export const MAX_AGENT_MODELS = 40

const readable =
  <S extends z.ZodType>(schema: S, max: number) =>
  (l: unknown[]): z.output<S>[] =>
    l.slice(0, max).flatMap((a) => {
      const r = schema.safeParse(a)
      return r.success ? [r.data] : []
    })

/** One agent on the Mac's list. The flags say what its threads have; a flag that is missing or unreadable is a no, so the part is hidden. */
export const OfferedAgent = z.object({
  id: ThreadAgentStrict,
  name: z.string().min(1).max(THREAD_AGENT_MAX),
  /** It can be chosen for a new thread now. A thread that has it already is listed with it off, for its name. */
  ready: z.boolean().catch(false).default(false),
  /** "/" commands and plugins. */
  commands: z.boolean().catch(false).default(false),
  /** Its models, the best first. Empty: there is nothing to choose, and nothing is asked. */
  models: z.array(z.unknown()).transform(readable(AgentModel, MAX_AGENT_MODELS)).catch([]).default([]),
  /** The plan limits and usage Talos shows are its own. */
  limits: z.boolean().catch(false).default(false),
  /** It can be switched to a terminal. */
  terminal: z.boolean().catch(false).default(false),
  /** Scheduled jobs can post in its threads. */
  jobs: z.boolean().catch(false).default(false),
  /** Its projects can be let into the agent's folder. */
  agent_folder: z.boolean().catch(false).default(false),
})
export type OfferedAgentT = z.infer<typeof OfferedAgent>

/** The list as read: an entry this build cannot read is left out, the rest stays. */
export const OfferedAgents = z.array(z.unknown()).transform(readable(OfferedAgent, 16)).optional().catch(undefined)

/**
 * The parent a thread of another agent is saved with: a name no thread has. A Talos from before `Thread.agent` does not see the agent and
 * would start Claude in the thread; it never starts a thread whose parent is not there, so its messages wait instead. This build does not
 * read it as a parent (`parentThread`).
 */
export const NO_CLAUDE_PARENT = 'not_for_claude'
/** The same for another agent's thread that is a project (projects.ts): the parent alone says both. */
export const OTHER_AGENT_PROJECT_PARENT = 'project_not_for_claude'

type AgentThread = {
  id: string
  kind: string
  archived?: boolean
  agent?: string | undefined
  parent_id?: string | undefined
  session?: 'shared' | 'dedicated' | undefined
  runtime?: 'cli' | 'sdk' | undefined
}

/** What a thread of another agent is always saved with: its own session, run by the bridge, in no pane, under no thread. Unchanged: the same object. */
export function settleAgentThreads<C extends { threads: readonly AgentThread[] }>(config: C): C {
  // which of the two parents it has is settled with the projects (projects.ts `settleProjects`)
  const parent = (t: AgentThread) =>
    t.parent_id === OTHER_AGENT_PROJECT_PARENT ? OTHER_AGENT_PROJECT_PARENT : NO_CLAUDE_PARENT
  const settled = (t: AgentThread) =>
    otherAgent(t) === undefined ||
    ((t.archived || t.session === 'dedicated') && t.runtime === 'sdk' && t.parent_id === parent(t))
  if (config.threads.every(settled)) return config
  return {
    ...config,
    threads: config.threads.map((t) =>
      settled(t) ? t : { ...t, ...(t.archived ? {} : { session: 'dedicated' }), runtime: 'sdk', parent_id: parent(t) },
    ),
  }
}

/**
 * Patch-time rule for who answers, on the config about to be written. A thread keeps the agent it was made with. A new thread gets another
 * agent only from the signed-in owner (`owner`), and only one this Mac offers now (`offers`). Returns a reason, or null.
 */
export function threadAgentIssue(
  before: { threads: readonly AgentThread[] },
  after: { threads: readonly AgentThread[]; default_thread: string },
  by: { owner: boolean; offers: readonly string[] },
): string | null {
  for (const t of after.threads) {
    const was = before.threads.find((x) => x.id === t.id)
    const agent = otherAgent(t)
    if (was) {
      if (otherAgent(was) !== agent) return 'Who answers a thread is chosen when it is made, and stays.'
      if (agent !== undefined && t.id === after.default_thread)
        return 'Only a thread that Claude answers can be the default thread.'
      continue
    }
    if (t.id === NO_CLAUDE_PARENT || t.id === OTHER_AGENT_PROJECT_PARENT)
      return 'That thread id is taken; pick another one.'
    if (agent === undefined) continue
    if (!by.owner) return 'Only the owner can choose who answers a thread.'
    if (!ThreadAgentStrict.safeParse(agent).success || !by.offers.includes(agent))
      return 'That agent is not ready on your Mac.'
    if (t.kind === 'system' || t.id === after.default_thread) return 'Only Claude can answer this thread.'
  }
  return null
}
