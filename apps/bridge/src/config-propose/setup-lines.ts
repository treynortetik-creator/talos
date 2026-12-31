// The fixed sentences the owner reads after a thread's session or folder was set up (beside "Changed <field>: old → new. To undo:
// ..."): only fixed templates and values the protocol already validated (a thread's name, a folder, a model name) go in them.
// Usage: today's Claude-plan usage is not read on the bridge cheaply (it is the Mac app's status line), so it is left out.
import { homedir } from 'node:os'
import { basename, isAbsolute, relative, sep } from 'node:path'
import { type AgentConfigT, type ConfigChange, describeValue, labelOfPath, undoText } from '@talos-app/protocol'

type Setup = { session?: unknown; session_opts?: { cwd?: unknown } }

/** A folder as the owner knows it, by name and never by path: "the Errands folder in your Documents". */
export function folderWords(path: string, home: string = homedir()): string {
  const parts = relative(home, path).split(sep)
  if (parts[0] === '') return 'your home folder'
  const top = ['Desktop', 'Documents', 'Downloads'].find((d) => d === parts[0])
  if (top && parts.length === 1) return `your ${top}`
  const where = top ? ` in your ${top}` : parts.length === 1 && parts[0] !== '..' ? ' in your home folder' : ''
  return `the ${basename(path)} folder${where}`
}

/** The changes as the owner reads them: a thread's folder by name. The agent's own text keeps the path. */
export function withFolderWords(changes: readonly ConfigChange[]): ConfigChange[] {
  const named = (v: unknown) => (typeof v === 'string' && isAbsolute(v) ? folderWords(v) : v)
  return changes.map((c) =>
    /^threads\.[^.]+\.session_opts\.cwd$/.test(c.path)
      ? ({ ...c, old: named(c.old), new: named(c.new) } as ConfigChange)
      : c,
  )
}

/** One sentence for each thread that now has its own session, and one for each that now works in a folder. `folder`: how it is named. */
export function setupLines(
  changes: readonly ConfigChange[],
  config: AgentConfigT,
  folder: (path: string) => string = folderWords,
): string[] {
  const out: string[] = []
  const name = (id: string) => config.threads.find((t) => t.id === id)?.name ?? id
  for (const c of changes) {
    const made = /^threads\.([a-z][a-z0-9_]{0,31})$/.exec(c.path)
    const field = /^threads\.([a-z][a-z0-9_]{0,31})\.(session|session_opts\.cwd)$/.exec(c.path)
    const id = made?.[1] ?? field?.[1]
    if (!id) continue
    const v = made ? (c.new as Setup | null) : null
    if ((made && v?.session === 'dedicated') || (field?.[2] === 'session' && c.new === 'dedicated'))
      out.push(`${name(id)} now has its own session (uses your Claude plan).`)
    const cwd = made ? v?.session_opts?.cwd : field?.[2] === 'session_opts.cwd' ? c.new : undefined
    if (typeof cwd === 'string' && cwd) out.push(`${name(id)} now works in ${folder(cwd)}.`)
  }
  return out
}

/** Ends the sentence; a value that ends one already (a note, a topic) gets no second full stop. */
const ended = (s: string): string => (/[.!?]$/.test(s) ? s : `${s}.`)
// what a field reads as when nothing is set
const NO_NAME = 'You'
const MAIN_MODEL = 'the same as your main agent'

const THREAD_CHANGE = /^threads\.([^.]+)(?:\.(.+))?$/

/**
 * What changed, as a person says it: "Your agent is called Atlas now." `here` is the chat the line is posted in. A change that
 * `setupLines` says already is left out, and so is this chat taking the agent's new name with it.
 */
export function plainChanges(changes: readonly ConfigChange[], config: AgentConfigT, here: string): string {
  const agent = changes.find((c) => c.path === 'agent.name')?.new
  const said = changes.map((c) => {
    if (c.path === 'agent.name') return `Your agent is called ${c.new} now.`
    if (c.path === 'owner.display_name')
      return c.new === NO_NAME ? 'Your agent has no name for you anymore.' : `Your agent calls you ${c.new} now.`
    const [, id, field] = THREAD_CHANGE.exec(c.path) ?? []
    const value = field === 'model' && c.new === 'inherit' ? MAIN_MODEL : describeValue(c.path, c.new, config)
    if (c.path === 'keep_awake_on_ac' && typeof c.new === 'boolean')
      return c.new
        ? `This Mac stays awake while plugged in, and Talos opens when you log in. If macOS asks, approve Talos in System Settings → General → Login Items.`
        : "This Mac may go to sleep again, also while it's plugged in."
    if (!id && typeof c.new === 'boolean') return `${labelOfPath(c.path)}: ${c.new ? 'on' : 'off'} now.`
    if (!id) return ended(`${labelOfPath(c.path)}: now ${value}`)
    if (!field) return `New thread: ${value}.`
    if (field === 'name') {
      if (id === here) return c.new === agent ? '' : `This chat is called ${c.new} now.`
      return `The thread ${c.old} is called ${c.new} now.`
    }
    if (setupLines([c], config).length > 0) return ''
    const name = config.threads.find((t) => t.id === id)?.name ?? id
    if (field === 'archived') return c.new === true ? `${name} is archived now.` : `${name} is back from the archive.`
    if (field === 'session') return `${name} has no session of its own anymore; your main agent answers there.`
    if (field === 'parent' && c.new === null) return `${name} is no longer under another thread.`
    if (typeof c.new === 'boolean')
      return `${name}, ${labelOfPath(c.path).slice(`Thread ${id} `.length)}: ${c.new ? 'on' : 'off'} now.`
    return ended(`${name}, ${labelOfPath(c.path).slice(`Thread ${id} `.length)}: now ${value}`)
  })
  return said.filter(Boolean).join(' ')
}

/** The app folds the "To undo" line. In a chat use thread names, in the agent's copy keep the ids. */
export function plainUndo(changes: readonly ConfigChange[], config: AgentConfigT, here?: string): string {
  // The agent can move work alerts to another thread, but can't clear the first choice.
  const reversible = changes.filter((c) => c.path !== 'work.thread' || typeof c.old === 'string')
  if (!reversible.length) return ''
  if (here === undefined) return undoText(reversible, config)
  const parts = reversible.map((c) => {
    const [, id, field] = THREAD_CHANGE.exec(c.path) ?? []
    let part = undoText([c], config).replace(/^To undo: |\.$/g, '')
    if (c.path === 'owner.display_name' && c.old === NO_NAME) part = `${labelOfPath(c.path)} back to none`
    if (field === 'model' && c.old === 'inherit') part = `${labelOfPath(c.path)} back to ${MAIN_MODEL}`
    const name = config.threads.find((t) => t.id === id)?.name
    if (field === 'name')
      return `the name of ${id === here ? 'this chat' : `the thread ${name ?? id}`} back to ${c.old}`
    return id && name ? part.replace(new RegExp(`\\bthread ${id}\\b`, 'i'), () => name) : part
  })
  return ended(`To undo: ${parts.join('; ')}`)
}
