// A project's folder (packages/protocol/src/projects.ts) when the owner saves it: never the agent's folder, inside it or around it, and made
// when it is not there yet (the app proposes `Documents/<name>`). Only the last folder of the path is made, only by the owner's own change,
// and only after every check that needs no folder; what was made is taken away again when the change is refused after all.
// The sentences are the owner's: the app shows them as they are.
import { mkdirSync, rmdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { type AgentConfigT, checkWorkerCwd, FOLDER_WORDING, projectOf } from '@talos-app/protocol'
import { say } from '../owner-words.ts'
import { projectFolderProblem } from '../supervisor/project-start.ts'
import { fenceSafe } from '../supervisor/worker-policy.ts'
import { checkWorkerFolder, realFolder, refusedFolder, resolvedRoots, type WorkerRoots } from '../worker/patch-check.ts'

const NEAR_AGENT = "A project can't share the agent's folder, sit inside it or have it inside. Choose another folder."
const NAME =
  "This folder has a character in its name or path that doesn't work for projects: * ? [ ] { } ( ). Choose another folder."
const quoted = (path: string) => `“${basename(path) || path}”`

/** Null: nothing is there. Undefined: the system will not let Talos look. */
const isFolder = (p: string): boolean | null | undefined => {
  try {
    return statSync(p).isDirectory()
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? null : code === 'EPERM' || code === 'EACCES' ? undefined : false
  }
}

const notLet = (cwd: string) =>
  say({
    mac: `Your Mac didn't let Talos make the folder ${quoted(cwd)}. Choose another folder, or allow it in System Settings, Privacy & Security, Files and Folders.`,
    linux: `Your computer didn't let Talos make the folder ${quoted(cwd)}. Choose another folder.`,
  })

function make(cwd: string, roots: WorkerRoots): string | null {
  const parent = realFolder(dirname(cwd))
  // a folder macOS keeps from Talos is there, but has no real path for it
  if (parent === null && isFolder(dirname(cwd)) !== null) return notLet(cwd)
  if (parent === null)
    return `The folder ${quoted(cwd)} can't be made, because ${quoted(dirname(cwd))} isn't there. Choose another folder.`
  const target = join(parent, basename(cwd))
  if (roots.agentDir && projectFolderProblem(target, roots.agentDir)) return NEAR_AGENT
  const why = checkWorkerCwd(target, resolvedRoots(roots))
  if (why || refusedFolder(target, roots))
    return `The folder ${quoted(cwd)} can't be made there. Choose another folder.`
  try {
    mkdirSync(target)
    return null
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') return notLet(cwd)
    return `The folder ${quoted(cwd)} can't be made. Choose another folder.`
  }
}

/**
 * The folders of the projects this change makes or moves: each checked, and made when it is missing and `mayMake`. `undo` takes away what
 * was made here (only while it is still empty).
 */
export function settleProjectFolders(
  before: AgentConfigT,
  after: AgentConfigT,
  roots: WorkerRoots,
  mayMake: boolean,
): { issue: string } | { undo: () => void } {
  const made: string[] = []
  const undo = () => {
    for (const f of made)
      try {
        rmdirSync(f)
      } catch {
        // something is in it already, or it is gone
      }
  }
  const refuse = (issue: string) => {
    undo()
    return { issue }
  }
  for (const t of after.threads) {
    const cwd = t.session_opts?.cwd?.replace(/(?<=.)\/+$/, '')
    const was = before.threads.find((x) => x.id === t.id)
    if (!cwd || !projectOf(t) || t.archived) continue
    if (projectOf(was) && !was?.archived && was?.session_opts?.cwd === t.session_opts?.cwd) continue
    const lexical = checkWorkerCwd(cwd, roots)
    if (lexical) return refuse(lexical)
    if (!fenceSafe(realFolder(cwd) ?? cwd)) return refuse(NAME)
    const there = isFolder(cwd)
    if (there === undefined) return refuse(FOLDER_WORDING.noAccess)
    if (there === false) return refuse(`${quoted(cwd)} isn't a folder. Choose another one.`)
    if (there === null && mayMake) {
      const why = make(cwd, roots)
      if (why) return refuse(why)
      made.push(cwd)
    }
    if (roots.agentDir && projectFolderProblem(cwd, roots.agentDir)) return refuse(NEAR_AGENT)
    const why = checkWorkerFolder(cwd, roots)
    if (why) return refuse(why)
  }
  return { undo }
}
