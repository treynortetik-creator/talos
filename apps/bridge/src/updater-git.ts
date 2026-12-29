// The updater's git. The checkout the updater moves is a folder an agent can write to (its .git/config, hooks, refs, control files),
// so plain `git` there would run what that folder names: `core.fsmonitor` (a program, run by `git status`), hooks (`.git/hooks`,
// `core.hooksPath`, run by checkout and pull), filters, aliases, and it would read grafts and replace refs that forge ancestry.
// Every git call in the update, rollback, good-start and version paths goes through here: no fsmonitor, no hooks, no commit graph,
// the git folder and work tree given outright, and an environment of only what git needs (no GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_*,
// GIT_EXEC_PATH or other GIT_* from the caller; no system or user git config; no prompt; no replace objects). And before the first
// call `checkoutProblem` refuses a checkout whose own config names a program, another config file or another way onto the network
// (a denylist: worktrees, shallow clones and ordinary settings pass). auto-update-apply.sh's g() and preflight() (the Mac app's
// signed updater) still keep their older, stricter allowlist.
// This is a TRIPWIRE for the git path: the main protection is the write guard on the checkout's folder (kit/hooks/pre-tool-guard.py,
// apps/bridge/src/guards/rules.ts); the real fix is the sha256-pinned release tarball (the archive checkout, which has no .git).
// Node builtins, run-command.ts and talos-python.ts (node builtins itself) only: rollback.ts must load when the rest of the CLI cannot.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Run, RunResult } from './run-command.ts'
import { gitWord } from './talos-python.ts'

/**
 * The `-c` options in front of every updater git command. An empty core.fsmonitor is "off" (proved by updater-trust.test.ts). The
 * protocol limits leave https, ssh and a local path (file) as the only ways git may reach a remote: `ext::` and every other transport
 * (which would run a program, or talk plain text) is off whatever the checkout's remote says.
 */
export const UPDATER_GIT_OPTS: readonly string[] = [
  '-c',
  'core.fsmonitor=',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.commitGraph=false',
  '-c',
  'core.alternateRefsCommand=',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.https.allow=always',
  '-c',
  'protocol.ssh.allow=always',
  '-c',
  'protocol.file.allow=always',
  // a submodule has a config of its own (.git/modules/<name>/config) that checkoutProblem never reads: never touch one
  '-c',
  'submodule.recurse=false',
  '-c',
  'fetch.recurseSubmodules=false',
]

/** What git is given from the caller's environment; everything else, GIT_* included, is dropped. The agent socket is for an ssh remote. */
const KEEP = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
]

export function updaterGitEnv(src: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    // a transport git counts as "user" only (none are left on by the -c limits, but no caller can turn one back on)
    GIT_PROTOCOL_FROM_USER: '0',
  }
  for (const k of KEEP) {
    const v = src[k]
    if (v) env[k] = v
  }
  return env
}

// for folders only: a file's real path goes through realFileSync (real-file.ts), as realpath can name a hard-linked file by another of its names
/** A symlinked folder (/var -> /private/var) must compare equal to the path git prints. */
export function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/**
 * The argument vector of one hardened git command in the checkout `repo` (the command word `git` included). safe.directory names the
 * checkout so a clone owned by another user still resolves with the global config gone; the git folder and work tree are given
 * outright, so a core.worktree or a GIT_DIR cannot move them.
 */
export function updaterGitArgv(repo: string, ...args: string[]): string[] {
  const r = realOr(repo)
  return [
    gitWord(),
    ...UPDATER_GIT_OPTS,
    '-c',
    `safe.directory=${r}`,
    `--git-dir=${join(r, '.git')}`,
    `--work-tree=${r}`,
    ...args,
  ]
}

/**
 * A config key split the way git reads it: the section and the last part are not case sensitive, the subsection (between them) is.
 * `Remote.Origin.URL` and `remote.origin.url` are one key; `remote.Origin.url` is another remote.
 */
export function splitConfigKey(raw: string): { section: string; sub: string | undefined; name: string } {
  const first = raw.indexOf('.')
  const last = raw.lastIndexOf('.')
  if (first < 0) return { section: raw.toLowerCase(), sub: undefined, name: '' }
  return {
    section: raw.slice(0, first).toLowerCase(),
    sub: first === last ? undefined : raw.slice(first + 1, last),
    name: raw.slice(last + 1).toLowerCase(),
  }
}

const CORE_PROGRAMS = new Set([
  'fsmonitor',
  'sshcommand',
  'pager',
  'editor',
  'askpass',
  'gitproxy',
  'alternaterefscommand',
])
const BOOLEAN = /^(true|false|yes|no|on|off|1|0)?$/i

/**
 * Why one key of the checkout's own config (its .git/config, a worktree's config.worktree) makes it more than a plain clone, or
 * undefined. A DENYLIST: an ordinary repository (pull.rebase, commit.gpgsign, a worktree, a shallow clone, any other setting) is
 * fine; refused are the keys that name a program git would run, a file git would read as more config, or a way to reach the network
 * other than the remote's own https or ssh, on the fetch, pull, checkout, merge, status and rev-parse the updater runs. `gitDir` and
 * `repo` place a relative core.worktree.
 */
export function configProblem(
  key: string,
  value: string | undefined,
  where: { repo: string; gitDir: string },
): string | undefined {
  const { section, sub, name } = splitConfigKey(key)
  const v = value ?? ''
  switch (section) {
    case 'core':
      if (sub !== undefined) return undefined
      if (CORE_PROGRAMS.has(name)) return 'it names a program git runs'
      // scripts/install-hooks.sh (run by the checkout's own install) sets core.hooksPath to the checkout's own .githooks: that value
      // only. The updater's own -c core.hooksPath=/dev/null wins over it anyway; any other folder is refused.
      if (name === 'hookspath') return v === '.githooks' ? undefined : 'it names a hooks folder'
      if (name === 'worktree') {
        const top = realOr(where.repo)
        const at = realOr(resolve(where.gitDir, v))
        return at === top || at.startsWith(`${top}/`) ? undefined : 'it moves the work tree outside the checkout'
      }
      return undefined
    case 'filter': // clean, smudge, process: programs run on checkout and status
      return 'a filter runs a program'
    case 'diff':
      if (sub === undefined && name === 'external') return 'it names a program git runs'
      if (sub !== undefined && (name === 'textconv' || name === 'command')) return 'it names a program git runs'
      return undefined
    case 'merge':
      return sub !== undefined && name === 'driver' ? 'a merge driver runs a program' : undefined
    case 'difftool':
    case 'mergetool':
      return sub !== undefined && name === 'cmd' ? 'it names a program git runs' : undefined
    case 'pager': // pager.<command>: a command line unless it is a plain on/off
      return BOOLEAN.test(v.trim()) ? undefined : 'it names a program git runs'
    case 'trailer':
      return sub !== undefined && (name === 'command' || name === 'cmd') ? 'it names a program git runs' : undefined
    case 'include':
    case 'includeif':
      return 'it reads more config from another file'
    case 'credential':
      return name === 'helper' ? 'a credential helper is a program' : undefined
    case 'gpg':
      if (name === 'program') return 'it names a program git runs'
      if (sub?.toLowerCase() === 'ssh' && name === 'defaultkeycommand') return 'it names a program git runs'
      return undefined
    case 'sequence':
      return sub === undefined && name === 'editor' ? 'it names a program git runs' : undefined
    case 'alias':
      return v.trimStart().startsWith('!') ? 'a shell alias runs a program' : undefined
    case 'hook': // hook.<name>.command and .event: newer git starts these beside the files in the hooks folder
      return 'it names a program git runs'
    case 'uploadpack':
    case 'receivepack':
      return 'it changes what runs on the other end of a fetch or push'
    case 'remote':
      if (sub === undefined) return undefined
      if (name === 'uploadpack' || name === 'receivepack') return 'it names the program run for a fetch or push'
      if (name === 'vcs') return 'it names a remote helper program'
      if (name === 'proxy') return 'it sends the fetch through a proxy'
      return undefined
    case 'url':
      if ((name === 'insteadof' || name === 'pushinsteadof') && !/^https:\/\//i.test(sub ?? ''))
        return 'it rewrites a remote to something that is not https'
      return undefined
    case 'protocol':
      return name === 'allow' ? 'it changes which transports git may use' : undefined
    case 'http':
      if (name === 'proxy') return 'it sends the fetch through a proxy'
      // a cookie file is read into, or written from, every request to the remote
      if (name === 'cookiefile' || name === 'savecookies') return 'it reads or writes a cookie file on fetch'
      return undefined
    case 'submodule':
      if (sub === undefined) return undefined
      if (name === 'update' && v.trimStart().startsWith('!')) return 'it names a program git runs'
      // a submodule's own git folder, named here, is one whose config is never judged (modules/ is refused for the same reason)
      if (name === 'gitdir') return "it names a submodule's own git folder"
      return undefined
    case 'extensions':
      // the submodule paths are then read from this config (submodule.<name>.gitdir), not from the work tree
      return name === 'submodulepathconfig' ? "it names where a submodule's git folder is" : undefined
    default:
      return undefined
  }
}

/** The problem `checkoutProblem` names when there is no .git at all: callers keep their own "not a git checkout" answer for it. */
export const NO_GIT = 'it has no .git folder'

/** What `checkoutProblem` asks git: the checkout's config, and the two folders git really reads it from. */
export type CheckoutReads = {
  /** `git config --list --show-scope --no-includes -z` output, or undefined when git could not be run. */
  config: () => string | undefined
  /**
   * The git folder and the common folder, exactly as git resolves them (`rev-parse --path-format=absolute --git-dir
   * --git-common-dir`): a worktree's `.git` file and its commondir are read by git, never parsed here, so a padded or odd
   * file cannot point the checks at one folder and git at another. Undefined when git could not say.
   */
  dirs: () => { gitDir: string; common: string } | undefined
}

/**
 * Why `repo` is not a plain git checkout, or undefined when it is: `.git` a real folder or a plain file (a worktree, a separate git
 * dir), and in the folders git really reads (`dirs`): none of the control files that forge history (info/grafts,
 * objects/info/alternates, refs/replace), no submodules (`modules/`: each has a config of its own that is never judged here), and
 * no key of the checkout's own config on the denylist (`configProblem`). A shallow clone and a worktree are plain.
 *
 * Attributes (info/attributes, core.attributesFile) are allowed: an attribute only names a driver, and every driver that runs a
 * program (filter.*, diff.*.textconv / command, merge.*.driver) is denied as config, so an attribute alone runs nothing.
 *
 * Only the checkout's own scopes are judged (local, worktree): the updater's own -c options are 'command', and system and global
 * config are the user's own files, not the checkout's (and off in the updater's environment). include.* and includeIf.* are
 * refused as keys rather than followed.
 */
export function checkoutProblem(repo: string, reads: CheckoutReads): string | undefined {
  const gd = join(repo, '.git')
  const st = lstatSync(gd, { throwIfNoEntry: false })
  if (!st) return NO_GIT
  if (st.isSymbolicLink() || !(st.isDirectory() || st.isFile())) return '.git is a link, not a folder or a file'
  const dirs = reads.dirs()
  if (!dirs) return 'git could not say where its git folder is'
  const { gitDir, common } = dirs
  for (const dir of new Set([gitDir, common])) {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return 'its git folder is not a folder'
    const label = dir === common && dir !== gitDir ? 'its common git folder' : 'its git folder'
    for (const f of ['info/grafts', 'objects/info/alternates']) {
      if (lstatSync(join(dir, f), { throwIfNoEntry: false })) return `${label} has ${f}`
    }
    if (lstatSync(join(dir, 'modules'), { throwIfNoEntry: false })) return `${label} has submodules (modules/)`
    try {
      if (existsSync(join(dir, 'refs', 'replace')) && readdirSync(join(dir, 'refs', 'replace')).length > 0)
        return 'it has a refs/replace entry'
      if (/ refs\/replace\//.test(readFileSync(join(dir, 'packed-refs'), 'utf8')))
        return 'packed-refs has a refs/replace entry'
    } catch {
      // no packed-refs: nothing there
    }
  }
  const cfg = reads.config()
  if (cfg === undefined) return 'its config could not be read'
  const parts = cfg.split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i] as string
    const entry = parts[i + 1] as string
    if (scope !== 'local' && scope !== 'worktree') continue
    const nl = entry.indexOf('\n')
    const key = nl < 0 ? entry : entry.slice(0, nl)
    const value = nl < 0 ? undefined : entry.slice(nl + 1)
    const why = configProblem(key, value, { repo, gitDir })
    if (why) return `its config sets ${key} (${why})`
  }
  return undefined
}

/** The same check through a runner of git commands: `checkoutProblem` with every read made by the hardened git. */
export function checkoutProblemVia(run: Run, repo: string): string | undefined {
  const git = (...a: string[]) => run(updaterGitArgv(repo, ...a), repo, { env: updaterGitEnv() })
  return checkoutProblem(repo, {
    config: () => {
      const r = git('config', '--list', '--show-scope', '--no-includes', '-z')
      return r.code === 0 ? r.out : undefined
    },
    dirs: () => {
      const r = git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')
      if (r.code !== 0) return undefined
      const [gitDir, common, ...rest] = r.out.split('\n').filter((l) => l !== '')
      return gitDir && common && rest.length === 0 ? { gitDir, common } : undefined
    },
  })
}

/**
 * A `git(...)` that runs hardened through `run` (the runner a caller injects in tests, or runCommand) in `repo`. Before the first call
 * the checkout is checked once; a checkout that is not a plain clone answers every call with a failure that says why.
 */
export function updaterGit(run: Run, repo: string): (...args: string[]) => RunResult {
  let problem: string | undefined | null = null
  return (...args) => {
    if (problem === null) problem = checkoutProblemVia(run, repo)
    if (problem) return { code: 1, out: `not a plain git clone: ${problem}` }
    return run(updaterGitArgv(repo, ...args), repo, { env: updaterGitEnv() })
  }
}
