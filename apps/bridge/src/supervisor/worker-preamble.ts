// The preamble a thread session starts with (--append-system-prompt; the Mac's WorkerManager.preamble in WorkerSupport.swift):
// the thread's own threads/<id>/WORKER.md in the agent folder, or the default text when there is none. Ported exactly, by the
// Mac's reading rules: a file that cannot be read, is not UTF-8, or holds only whitespace is none; one that is too long is cut
// to its first PREAMBLE_MAX characters, counted as Swift counts them (grapheme clusters, not UTF-16 units or bytes).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectSettings } from '@talos-app/protocol'
import { projectOpening } from './project-start.ts'
import { stateHome } from './thread-state-seed.ts'

/** Swift's `String.prefix(8000)`: characters, as a reader sees them. */
export const PREAMBLE_MAX = 8000

/** Foundation's `.whitespacesAndNewlines`: Unicode Zs and tab, plus U+000A-U+000D, U+0085, U+2028 and U+2029 (not JS `\s`). */
const BLANK = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/u

/**
 * The default text: only what is about this thread, and a pointer. The rules for using the Talos tools have one home,
 * instructions.ts (what the MCP server tells the agent), so they are not repeated here. The Mac's WorkerSupport.swift carries
 * the same words (a test compares it with the literal there). `stateFile` is where the state file is named: the relative path, right
 * in the agent folder; the absolute one for a worker outside it, where a relative path names nothing.
 */
export function defaultPreamble(id: string, stateFile = `threads/${id}.state.md`): string {
  return (
    `You are the session for the Talos thread "${id}".\n` +
    `Keep ${stateFile} current (under 8,000 characters). Use the supplied LIVE STATE first. Read the file only if that state is missing, cut short, has changed or lacks detail you need.\n` +
    'No git commands in the agent folder.'
  )
}

function firstCharacters(s: string, n: number): string {
  let out = ''
  let count = 0
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)) {
    if (count === n) break
    out += segment
    count++
  }
  return out
}

/** The thread's own WORKER.md, as far as it is handed over; null when there is none. */
export function threadRules(agentDir: string, id: string): string | null {
  let text: string | null = null
  try {
    // a byte that is not UTF-8 makes the whole file none, as String(data:encoding:.utf8) does; a leading BOM is dropped, as it
    // drops it (checked on macOS 26)
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(agentDir, 'threads', id, 'WORKER.md')))
  } catch {
    text = null
  }
  return text !== null && !BLANK.test(text) ? firstCharacters(text, PREAMBLE_MAX) : null
}

/**
 * The thread's preamble now (read at every start, as the Mac does). `folder`: the session's folder when it is not the agent folder
 * (else null). Then the default text names the state file by its absolute path: the one the start seeds under `agentDir`, or, for a
 * lead, its own BOARD.md (its fence leaves it no way to edit the state file under the agent folder).
 */
export function workerPreamble(
  agentDir: string,
  id: string,
  folder: string | null = null,
  sharedOk = true,
  fence?: string | null,
  memory = true,
  /** The thread is a project: its own opening text (project-start.ts), and the thread's WORKER.md after it. */
  project?: ProjectSettings,
  /** Its commands run in the lock (project-lock.ts). */
  locked = false,
  localOnly = false,
): string {
  const own = threadRules(agentDir, id)
  if (project) {
    const state = stateHome(folder, agentDir, id, sharedOk, fence, localOnly).file
    return [projectOpening(id, state, agentDir, project, locked), own].filter((x) => x !== null).join('\n\n')
  }
  if (own !== null && (!localOnly || !memory)) return own
  if (!memory) return `You are the session for the Talos thread "${id}".\nNo git commands in the agent folder.`
  const state = folder === null ? undefined : stateHome(folder, agentDir, id, sharedOk, fence, localOnly).file
  return [defaultPreamble(id, state), own].filter(Boolean).join('\n\n')
}
