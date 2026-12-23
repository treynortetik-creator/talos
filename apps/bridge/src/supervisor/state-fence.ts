// The folder whose fence a thread session will CARRY and that denies the agent folder (a lead's fence): the thread's state file cannot
// live under the agent folder then (a deny beats an allow), so it is kept in that folder's `.talos-threads` (thread-state-seed.ts).
// What a session carries is what the planner copies into its settings (workers-wiring.ts): the project settings of its own folder and
// its repo roots (worker/project-settings.ts sessionSettingsFolders), and, for a sub-thread whose folder is outside its parent's, the
// parent's folder and roots too (parentFolderRules). The Mac app reads the same two inputs: every settings file down to the folder, and
// parentCwd's. A rule is read with the planner's path-rule matcher (path-rule.ts), `~` and globs included.
import { realFileOrNull as realOrNull } from '../real-file.ts'
import { folderNarrowingRules, type SettingsFolder, sessionSettingsFolders } from '../worker/project-settings.ts'
import { ruleNames } from './path-rule.ts'
import { isLeadFolder } from './thread-state-seed.ts'
import { absolutize, spellings } from './worker-policy.ts'

/**
 * Whether a deny rule (made absolute) denies a file tool `path`. Claude Code matches a file path with `Edit( )` for every writing tool
 * and `Read( )` for every reading one, and no other tool name (a `Write( )` path rule never matches); a bare `Edit` denies every edit.
 * A bare `Read` or `Write` denies no path here: the state file is judged by Edit and by Read path rules.
 */
function denies(rule: string, path: string, home: string): boolean {
  const open = rule.indexOf('(')
  const tool = open < 0 ? rule : rule.slice(0, open)
  if (tool !== 'Edit' && tool !== 'Read') return false
  if (open < 0) return tool === 'Edit'
  if (!rule.endsWith(')')) return false
  const pattern = rule.slice(open + 1, -1)
  return pattern === '' || pattern === '*' ? tool === 'Edit' : ruleNames(pattern, path, home)
}

/**
 * The first folder among the thread's own, its repo roots and (`parentCwd`, given when its folder is outside its parent's) its
 * parent's and their roots whose settings deny Read or Edit of the thread's state file under the agent folder AND whose target file
 * no carried deny (any of those folders' rules, the agent folder's too, in either spelling of the folder) names; null when no
 * folder's settings deny the agent file (the thread carries no such fence); `refused` when some do but the target is denied in each.
 * The target is that folder's `.talos-threads/<id>.state.md`, or its `BOARD.md` when the kit's hook is too old for the first
 * (`sharedOk` false) and the folder is a lead's (a `.talos-lead` marker). A folder at or under the agent folder is never one.
 */
export function carriedFenceFolder(
  loaded: readonly SettingsFolder[],
  parentCwd: string | null,
  agentDir: string,
  threadId: string,
  home: string,
  sharedOk = true,
): string | null | { refused: string } {
  const parent = parentCwd === null ? null : sessionSettingsFolders(realOrNull(parentCwd) ?? parentCwd, agentDir)
  const agent = realOrNull(agentDir)
  const agentFiles = spellings(agentDir).map((a) => `${a.replace(/\/+$/, '')}/threads/${threadId}.state.md`)
  // every carried deny, and those of the folders the file may go in. A folder can be listed twice (the main checkout of the thread's
  // worktree and of its parent's), its rules held at another worktree each time (`also_at`), so a repeat is added, never skipped;
  // the agent folder's rules are carried too (into its worktree, or from a parent there), though the file never goes in it
  const all: string[] = []
  const rules = new Map<string, string[]>()
  for (const c of [...loaded, ...(parent && 'folders' in parent ? parent.folders : [])]) {
    const { deny } = folderNarrowingRules([c], absolutize)
    all.push(...deny)
    if (c.agent_folder || (agent !== null && (c.folder === agent || c.folder.startsWith(`${agent}/`)))) continue
    rules.set(c.folder, [...(rules.get(c.folder) ?? []), ...deny])
  }
  let blocked: { folder: string; target: string } | null = null
  for (const [folder, deny] of rules) {
    if (!deny.some((r) => agentFiles.some((f) => denies(r, f, home)))) continue
    const rel = !sharedOk && isLeadFolder(folder) ? 'BOARD.md' : `.talos-threads/${threadId}.state.md`
    const targets = spellings(folder).map((f) => `${f.replace(/\/+$/, '')}/${rel}`)
    if (all.some((r) => targets.some((t) => denies(r, t, home)))) {
      blocked ??= { folder, target: rel }
      continue
    }
    return folder
  }
  return blocked === null
    ? null
    : {
        refused: `the thread's state file cannot be placed: ${blocked.folder}'s settings deny the agent folder, and a carried rule (a protect list, or a project rule) also denies ${blocked.target} there, as in every such folder; change the rule or the thread's folder`,
      }
}
