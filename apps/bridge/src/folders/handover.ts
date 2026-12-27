// The note a thread is handed over with when the owner makes it a project (packages/protocol/src/projects.ts HANDOVER_KEY): written into the
// project's folder as HANDOVER.md before the thread moves. When it can't be written, nothing is saved and the thread stays as it was.
// A HANDOVER.md that is there already is never replaced. The files the owner ticked, copied before, get their place beside it (handover-files.ts).
// The sentences are the owner's: the app shows them as they are.
import { closeSync, constants, fsyncSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  type AgentConfigT,
  HANDOVER_FILE,
  HANDOVER_FILES_KEY,
  HANDOVER_KEY,
  HANDOVER_MAX,
  projectOf,
} from '@talos-app/protocol'
import { realFolder } from '../worker/patch-check.ts'
import { type CopiedFile, placeComing } from './handover-files.ts'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The notes in a patch by their thread, and the patch without them. A note that is not text comes back as null. */
export function takeHandovers(patch: Record<string, unknown>): {
  patch: Record<string, unknown>
  notes: Map<unknown, string | null>
} {
  const notes = new Map<unknown, string | null>()
  if (!Array.isArray(patch.threads)) return { patch, notes }
  const threads = patch.threads.map((t) => {
    if (!isObject(t) || !(HANDOVER_KEY in t)) return t
    // the files that go with it were looked at before (handover-files.ts)
    const { [HANDOVER_KEY]: note, [HANDOVER_FILES_KEY]: _files, ...rest } = t
    notes.set(t.id, typeof note === 'string' && note.trim() !== '' && note.length <= HANDOVER_MAX ? note : null)
    return rest
  })
  return notes.size > 0 ? { patch: { ...patch, threads }, notes } : { patch, notes }
}

/**
 * Writes each note into its project's folder, which is there by now, and puts the copies of the files that come along beside it. `undo` takes away
 * what was written here.
 */
export function writeHandovers(
  before: AgentConfigT,
  after: AgentConfigT,
  notes: ReadonlyMap<unknown, string | null>,
  files?: ReadonlyMap<unknown, readonly CopiedFile[]>,
): { issue: string } | { undo: () => void } {
  const made: string[] = []
  const undo = () => {
    for (const f of made) rmSync(f, { force: true })
  }
  const refuse = (issue: string) => {
    undo()
    return { issue }
  }
  for (const [id, note] of notes) {
    const t = after.threads.find((x) => x.id === id)
    if (!t || !projectOf(t) || projectOf(before.threads.find((x) => x.id === id)))
      return refuse('A handover note goes with a thread that becomes a project.')
    if (note === null)
      return refuse(`The handover note is empty or too long. It can have ${HANDOVER_MAX / 1000},000 characters.`)
    const cwd = t.session_opts?.cwd ?? ''
    const name = `“${basename(cwd) || cwd}”`
    const failed = `The handover note can't be written into ${name}, so nothing was moved. Choose another folder.`
    const folder = realFolder(cwd)
    if (folder === null) return refuse(failed)
    const file = join(folder, HANDOVER_FILE)
    let fd: number
    try {
      // a new file only: never over one that is there, never through a link
      fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return refuse(failed)
      return refuse(`There is already a handover note in ${name}. Choose another folder, or move that note away first.`)
    }
    made.push(file)
    try {
      // the note's file is there first, so a file with its name gets another one
      const along = placeComing(folder, files?.get(id) ?? [], made)
      if ('issue' in along) return refuse(along.issue)
      writeFileSync(fd, `${note.trimEnd()}\n${along.list}`)
      fsyncSync(fd)
    } catch {
      return refuse(failed)
    } finally {
      closeSync(fd)
    }
  }
  return { undo }
}
