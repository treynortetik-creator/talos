// The fixed sentences the owner reads after a thread's session or folder was set up (beside "Changed <field>: old → new. To undo:
// ..."): only fixed templates and values the protocol already validated (a thread's name, a folder, a model name) go in them.
// Usage: today's Claude-plan usage is not read on the bridge cheaply (it is the Mac app's status line), so it is left out.
import { homedir } from 'node:os'
import { basename, isAbsolute, relative, sep } from 'node:path'
import type { AgentConfigT, ConfigChange } from '@talos-app/protocol'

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
