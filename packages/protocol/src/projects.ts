// A project thread: a thread with a folder of its own that starts from that folder alone, without the agent's instructions and memory.
// The mark is `session_opts.project`; two settings go with it, `memory_lookup` ("May look things up in the agent's memory", on) and
// `agent_folder` ("May open the agent's folder", off). What a project starts with: apps/bridge/src/supervisor/project-start.ts and its
// Swift twin ProjectStart.swift.
//
// A Talos that does not know the mark must not run a project as one of the agent's own threads. So a project is also saved under a
// parent that is no thread (as another agent's thread is, thread-agent.ts): an older Mac never starts a thread whose parent is not
// there, and its messages wait. An app or Mac that drops the mark leaves that parent, and the thread is still read as a project.
// An archived project keeps its own session for the same reason (thread-sessions.ts): without one, an older Mac that restores it gives it to Main.
import { NO_CLAUDE_PARENT, OTHER_AGENT_PROJECT_PARENT, otherAgent } from './thread-agent.ts'

/** In the bridge's features: this Mac takes `session_opts.project` and its supervisor starts one as a project. */
export const PROJECTS_FEATURE = 'projects/1'

/** The parent a project is saved with: a name no thread has. This build does not read it as a parent (`parentThread`). */
export const PROJECT_PARENT = 'not_an_agent_thread'

/** The note a thread is handed over with when it becomes a project: a file in the project's folder, written by the Mac. */
export const HANDOVER_FILE = 'HANDOVER.md'
/** The most characters that note may have. */
export const HANDOVER_MAX = 32_000
/**
 * The key of that note on a thread in a `config.patch`, beside the mark. It is never a setting: the Mac writes the file and drops the key,
 * and when the file can't be written the whole change is refused, so the thread stays as it was.
 */
export const HANDOVER_KEY = 'handover'

export type ProjectSettings = {
  /** It may look things up in the agent's memory. */
  lookup: boolean
  /** It may open the agent's folder. */
  agentFolder: boolean
}

type Raw = { session_opts?: unknown; parent_id?: unknown } | null | undefined
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Is this what a project is saved with, whatever became of its mark? */
const savedAsProject = (t: Raw): boolean =>
  t?.parent_id === PROJECT_PARENT || t?.parent_id === OTHER_AGENT_PROJECT_PARENT

/**
 * The thread's project settings, or undefined for any other thread. The value may come straight from a file: a mark that cannot be read
 * is a project, and a setting that cannot be read is the closed one.
 */
export function projectOf(t: Raw): ProjectSettings | undefined {
  const o = isObject(t?.session_opts) ? t.session_opts : {}
  if (o.project === false) return undefined
  if (o.project === undefined && !savedAsProject(t)) return undefined
  return { lookup: o.memory_lookup === undefined || o.memory_lookup === true, agentFolder: o.agent_folder === true }
}

/** The settings in one word, as a session's launch record keeps them: another word is another start. */
export const projectKey = (p: ProjectSettings): string =>
  [p.lookup ? 'lookup' : '', p.agentFolder ? 'folder' : ''].filter(Boolean).join('+') || 'closed'

/** A thread that Main never answers and that sits under no thread, whatever it is saved with: another agent's, or a project. */
export const standsAlone = (t: ({ agent?: unknown } & NonNullable<Raw>) | null | undefined): boolean =>
  otherAgent(t) !== undefined || projectOf(t) !== undefined

type ProjectThread = {
  id: string
  name?: string
  kind: string
  archived?: boolean
  agent?: string | undefined
  parent_id?: string | undefined
  session?: 'shared' | 'dedicated' | undefined
  session_opts?: { cwd?: string | undefined; project?: boolean | undefined } | undefined
}

/** What a project is always saved with: the mark, its own session, and the parent that is no thread. Unchanged: the same object. */
export function settleProjects<C extends { threads: readonly ProjectThread[] }>(config: C): C {
  const settle = (t: ProjectThread): ProjectThread => {
    const project = projectOf(t) !== undefined
    if (otherAgent(t) !== undefined) {
      const parent_id = project ? OTHER_AGENT_PROJECT_PARENT : NO_CLAUDE_PARENT
      const marked = !project || t.session_opts?.project === true
      if (t.parent_id === parent_id && marked) return t
      return { ...t, parent_id, ...(marked ? {} : { session_opts: { ...t.session_opts, project: true } }) }
    }
    if (!project) {
      if (!savedAsProject(t)) return t
      const { parent_id: _p, ...rest } = t // the owner made it an agent's thread again
      return rest
    }
    if (t.session === 'dedicated' && t.parent_id === PROJECT_PARENT && t.session_opts?.project === true) return t
    return {
      ...t,
      session: 'dedicated',
      parent_id: PROJECT_PARENT,
      session_opts: { ...t.session_opts, project: true },
    }
  }
  const threads = config.threads.map(settle)
  return threads.some((t, i) => t !== config.threads[i]) ? { ...config, threads } : config
}

/**
 * Patch-time rule for projects, on the config about to be written. Only the signed-in owner (`owner`) makes a thread a project, ends one
 * or changes what it may open; a thread turns into one only while the Mac knows how to start it (`macSupports`). Returns a reason, or null.
 */
export function projectIssue(
  before: { threads: readonly ProjectThread[] },
  after: { threads: readonly ProjectThread[]; default_thread: string },
  by: { owner: boolean; macSupports: boolean },
): string | null {
  for (const t of after.threads) {
    if (t.id === PROJECT_PARENT) return 'That thread id is taken; pick another one.'
    const was = before.threads.find((x) => x.id === t.id)
    const had = projectOf(was)
    const has = projectOf(t)
    if (!by.owner && (had && projectKey(had)) !== (has && projectKey(has)))
      return 'Only the owner can change what a project may open.'
    if (!has) continue
    if (!t.session_opts?.cwd && (!had || was?.session_opts?.cwd)) return 'A project needs a folder of its own.'
    if (had) continue
    if (!by.macSupports) return 'Projects need a newer Talos on your Mac. Update it first.'
    if (t.kind === 'system' || t.id === after.default_thread) return "This thread can't become a project."
    if (t.parent_id && t.parent_id !== NO_CLAUDE_PARENT && !savedAsProject(t))
      return "A project can't sit under another thread. Take it out from there first."
    if (after.threads.some((x) => x.parent_id === t.id && !x.archived))
      return 'This thread has threads under it. Take them out first, then make it a project.'
  }
  return null
}

const NOT_IN_A_FOLDER_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/:\\*?[\]{}()<>"`!]/gu

/** The folder proposed for a new project: `Documents/<name>` in the home folder. Characters a folder for Talos can't have are left out. */
export function proposedProjectFolder(home: string, name: string): string {
  const clean = name
    .normalize('NFC')
    .replaceAll("'", '’')
    .replace(NOT_IN_A_FOLDER_NAME, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '')
  return `${home.replace(/\/+$/, '')}/Documents/${clean || 'Project'}`
}
