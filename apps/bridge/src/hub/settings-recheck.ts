// The check a hub request repeats on a worker session's recorded folders (split out of hub/server.ts, no change in what it does).

import {
  type CheckedFolder,
  type ProjectCheck,
  sessionSettingsFolders,
  sessionSettingsProblem,
} from '../worker/project-settings.ts'

/**
 * The folders a start recorded, checked again, and the session's folder's repo roots found again: a `.git` pointer written
 * after the start (a root the start never saw) is refused too, never only the folders the start knew.
 */
export function recheckSettings(check: ProjectCheck): string | null {
  const own = check.folders[0] as CheckedFolder
  // a session that loads only the user's settings (--setting-sources=user) loads none of its folders' files: what they say was
  // told at its start, and nothing here walks a tree at a request. Any other (the agent folder's, or one started before the
  // sources were recorded) is held to them.
  if (check.sources === 'user') return null
  // the agent folder's session loads them as Main does: its settings files again (a few small files), and its repo roots found
  // again; the skills, commands and subagents under it are the hook's to read again (with its own cache)
  const now = sessionSettingsFolders(own.folder, own.agent_folder ? own.folder : '/nonexistent-agent-folder')
  if ('problem' in now) return now.problem
  // compared as the strings the start recorded: a start records real paths (workers-wiring.ts), so a folder that resolves
  // anywhere else now (a link swapped in since) reads as new, never as the same one
  const known = new Set(check.folders.map((f) => f.folder))
  const added = now.folders.filter((f) => !known.has(f.folder))
  if (added.length > 0)
    return `the session's folder now loads settings from ${added[0]?.folder} as well, which its start did not check (a .git written since): remove it or move this thread's folder`
  return sessionSettingsProblem(check.folders)
}
