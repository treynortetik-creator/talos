// Main's Claude Code auto-memory, as the settings fragment every worker gets so it has Main's one memory and no second one.

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { regularText } from '../fsutil.ts'
import { projectSlug } from '../router/worker-context.ts'
import { gitRoots } from '../worker/project-settings.ts'
import { lastFlagValue, settingSources } from './worker-policy.ts'

/** Claude Code cuts a project folder's name at this many characters (with a hash it does not publish): longer is not derived. */
const SLUG_MAX = 200

export type MainAutoMemory = { autoMemoryEnabled: false } | { autoMemoryEnabled: true; autoMemoryDirectory: string }

type Json = Record<string, unknown>

/** Main's own `--settings` (a JSON object inline, or a file, relative to its folder); null when it has none or it cannot be read. */
function flagSettings(args: readonly string[], folder: string): Json | null {
  const v = lastFlagValue(args, '--settings')
  if (v === undefined) return null
  try {
    const t = v.trim()
    const j = JSON.parse(
      t.startsWith('{') && t.endsWith('}') ? t : (regularText(isAbsolute(v) ? v : join(folder, v)) ?? ''),
    )
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Json) : null
  } catch {
    return null
  }
}

/** The folder Claude Code names Main's project after: the git repo root of its working folder, for a worktree the main checkout's root, else the folder. */
function projectFolder(folder: string): string {
  const g = gitRoots(folder)
  if ('problem' in g || g.roots.length === 0) return folder
  const top = g.roots[0] as string
  // a worktree (its git folder has a commondir) is named after the main checkout; a submodule or a separate-git-dir repo after itself
  try {
    const text = readFileSync(join(top, '.git'), 'utf8').trim()
    if (
      g.roots.length > 1 &&
      text.startsWith('gitdir:') &&
      existsSync(join(resolve(top, text.slice(7).trim()), 'commondir'))
    )
      return g.roots[1] as string
  } catch {
    // a .git folder, not a file: the repo is this folder
  }
  return top
}

/**
 * Main's settings in Claude Code's order: its own `--settings`, then the agent folder's local, project and the user's `settings.json`
 * (a scope Main's `--setting-sources` leaves out is skipped), the first file that sets a key winning. `autoMemoryEnabled: false` (a kit
 * Main) gives just that. Otherwise `autoMemoryEnabled: true` (written out: the generated file outranks a lower file that says false,
 * which a folder of its own may load) and `autoMemoryDirectory`, absolute: Main's own value (`~/` is the home folder; Claude Code
 * ignores the key in project settings, and a bare `~` is invalid and means the default) or Claude Code's default,
 * `<claudeDir>/projects/<slug of the project folder>/memory`. Undefined when the folder cannot be told (a relative value, a name too long).
 */
export function mainAutoMemory(
  claudeDir: string,
  agentDir: string,
  userHome: string,
  args: readonly string[] = [],
  env: Record<string, string | undefined> = {},
): MainAutoMemory | undefined {
  let folder = agentDir
  try {
    folder = realpathSync(agentDir)
  } catch {
    // a folder that is not there keeps the name it was given
  }
  const sources = settingSources(args, env)
  const loads = (s: 'local' | 'project' | 'user') => sources === null || sources.has(s)
  const files: Array<[Json | null, boolean]> = [
    [flagSettings(args, folder), true],
    ...(['local', 'project', 'user'] as const).map((s): [Json | null, boolean] => {
      if (!loads(s)) return [null, false]
      const f =
        s === 'user'
          ? join(claudeDir, 'settings.json')
          : join(folder, '.claude', `settings.${s === 'local' ? 'local.' : ''}json`)
      try {
        return [JSON.parse(regularText(f) ?? '') as Json, s !== 'project']
      } catch {
        return [null, false] // missing or not JSON: Claude Code skips it too
      }
    }),
  ]
  let enabled: boolean | undefined
  let dir: string | undefined
  for (const [j, dirOk] of files) {
    if (!j) continue
    if (enabled === undefined && typeof j.autoMemoryEnabled === 'boolean') enabled = j.autoMemoryEnabled
    const d = j.autoMemoryDirectory
    if (dirOk && dir === undefined && typeof d === 'string' && d !== '' && d !== '~') dir = d
  }
  if (enabled === false) return { autoMemoryEnabled: false }
  if (dir !== undefined) {
    const abs = dir.startsWith('~/') ? join(userHome, dir.slice(1)) : dir
    return isAbsolute(abs) ? { autoMemoryEnabled: true, autoMemoryDirectory: abs } : undefined
  }
  let project = projectFolder(folder)
  try {
    project = realpathSync(project)
  } catch {
    // keeps its name
  }
  const slug = projectSlug(project)
  return slug.length > SLUG_MAX
    ? undefined
    : { autoMemoryEnabled: true, autoMemoryDirectory: join(claudeDir, 'projects', slug, 'memory') }
}
