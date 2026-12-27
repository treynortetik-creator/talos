// Whether a look at a project with git is only a look, and whether a commit, a push or a pull starts something of the project's own. A
// project's own git settings can name programs (to notice changes, to compare or show files, to fetch what is missing), and its hooks are
// programs: a stranger's project may bring both. So before a card may say that `git status` or `git diff` only shows something, the Mac reads
// those settings here, without running anything they name. For a look, whatever can't be read counts as bad. The check is of the moment
// the card is made.
import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { gitWord } from '../talos-python.ts'
import { configProblem, splitConfigKey, updaterGitEnv } from '../updater-git.ts'

/** The hooks git starts for each verb a card has fixed words for (packages/protocol/src/permission-words.ts). */
const LOOKS: Readonly<Record<string, readonly string[]>> = {
  status: ['post-index-change'],
  diff: ['post-index-change'],
  switch: ['post-checkout', 'post-index-change', 'reference-transaction'],
  branch: [],
  log: [],
  show: [],
}
const REFS = ['reference-transaction', 'pre-auto-gc']
const COMMITS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', ...REFS]
const CHANGES: Readonly<Record<string, readonly string[]>> = {
  add: ['post-index-change'],
  commit: COMMITS,
  push: ['pre-push', ...REFS],
  fetch: REFS,
  pull: [...COMMITS, 'pre-merge-commit', 'post-merge', 'post-checkout', 'pre-rebase', 'post-rewrite'],
}
const hooksFor = (table: Readonly<Record<string, readonly string[]>>, words: readonly string[]) =>
  words[0] === 'git' && Object.hasOwn(table, words[1] ?? '') ? table[words[1] as string] : undefined
export const isGitLook = (words: readonly string[]): boolean => hooksFor(LOOKS, words) !== undefined

/** One git command that reads and starts nothing, in an environment without GIT_* and without the owner's own settings. */
function read(cwd: string, ...args: string[]): string | undefined {
  const r = spawnSync(gitWord(), ['-c', 'core.fsmonitor=', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: updaterGitEnv(),
    timeout: 2_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return r.status === 0 && !r.error ? r.stdout : undefined
}

type Project = {
  /** Its top folder. */
  repo: string
  /** A setting, beside hooks, that can run something, reach out, or read another folder than this one. */
  runs: boolean
  /** It names the program that hands over the password when git reaches out. */
  asks: boolean
  /** The settings make git compare inside inner projects too. */
  inner: boolean
  /** What `hook.<name>.event` settings name. */
  events: Set<string>
  /** Where git looks for hooks here, `core.hooksPath` included. */
  hooks: string
}

/** No terminal, so no pager and no editor; nothing here asks for a password; an alias can't take the place of git's own verbs. Hooks are judged by what the verb starts. */
const NOT_STARTED =
  /^(?:core\.(?:hookspath|editor|pager)|sequence\.editor|(?:pager|alias|hook)\..*|credential\.(?:.*\.)?helper)$/is

/** The project around `cwd`; undefined when any part of it can't be read, outside a project, and in one that belongs to somebody else. */
function projectAt(cwd: string): Project | undefined {
  const dirs = read(cwd, 'rev-parse', '--path-format=absolute', '--git-dir', '--show-toplevel')
  const [gitDir, repo, ...rest] = (dirs ?? '').split('\n').filter((l) => l !== '')
  if (!gitDir || !repo || rest.length > 0) return undefined
  const config = read(cwd, 'config', '--list', '--show-scope', '--no-includes', '-z')
  // from the top folder: a hooks folder without a leading slash starts there
  const hooks = read(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks')?.replace(/\n$/, '')
  if (config === undefined || !hooks) return undefined
  const out: Project = { repo, runs: false, asks: false, inner: false, events: new Set(), hooks }
  const parts = config.split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] !== 'local' && parts[i] !== 'worktree') continue
    const [key = '', ...rows] = (parts[i + 1] as string).split('\n')
    const value = rows.join('\n')
    const { section, sub, name } = splitConfigKey(key)
    const full = [section, ...(sub === undefined ? [] : [sub]), name].join('.')
    // a hook's own name may be an event too
    if (section === 'hook') for (const event of [value.trim().toLowerCase(), sub ?? '']) out.events.add(event)
    if (section === 'credential' && name === 'helper') out.asks = true
    if (full === 'diff.submodule' && value !== 'short') out.inner = true
    out.runs ||=
      full === 'core.worktree' ||
      full === 'interactive.difffilter' ||
      full === 'extensions.partialclone' ||
      (section === 'remote' && (name === 'promisor' || name === 'partialclonefilter')) ||
      (!NOT_STARTED.test(full) && configProblem(key, value, { repo, gitDir }) !== undefined)
  }
  return out
}

/** Whether a hook for one of these events is there, as a file or a setting. Throws when the folder can't be read. */
const startsHook = (p: Project, events: readonly string[]): boolean =>
  events.some((e) => p.events.has(e) || lstatSync(join(p.hooks, e), { throwIfNoEntry: false }) !== undefined)

/** Whether git goes into the projects inside this one: they have settings and hooks of their own. */
function goesInside(p: Project, [, verb, ...args]: readonly string[]): boolean {
  if (p.inner || verb === 'status' || verb === 'switch' || verb === 'add' || verb === 'commit' || verb === 'pull')
    return true
  return verb === 'fetch' || (verb === 'diff' && !args.some((a) => a === '--staged' || a === '--cached'))
}

const INNER_MAX = 10
/** Whether every project inside this one is plain too: what git asks there is a `git status`. */
function innerPlain(p: Project, depth: number): boolean {
  const files = read(p.repo, 'ls-files', '--stage', '-z')
  if (files === undefined) return false
  const inner = files
    .split('\0')
    .filter((f) => f.startsWith('160000 '))
    .map((f) => join(p.repo, f.slice(f.indexOf('\t') + 1)))
    // a folder that was not filled has no settings, and git leaves it alone
    .filter((dir) => lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined)
  return (
    inner.length === 0 ||
    (depth < 3 && inner.length <= INNER_MAX && inner.every((d) => onlyLooks(STATUS, d, depth + 1)))
  )
}
const STATUS = ['git', 'status']

function onlyLooks(words: readonly string[], cwd: string, depth: number): boolean {
  const p = projectAt(cwd)
  if (!p || p.runs || startsHook(p, hooksFor(LOOKS, words) ?? [])) return false
  return !goesInside(p, words) || innerPlain(p, depth)
}

/** True only when nothing in the project around `cwd` can turn this look into more. */
export function gitOnlyLooks(words: readonly string[], cwd: string | undefined): boolean {
  try {
    return cwd !== undefined && isGitLook(words) && onlyLooks(words, cwd, 0)
  } catch {
    return false
  }
}

/** True only when the project around `cwd` could be read and nothing it brings runs with a commit. */
export function commitsPlainly(cwd: string): boolean {
  try {
    const p = projectAt(cwd)
    return p !== undefined && !p.runs && !startsHook(p, COMMITS) && innerPlain(p, 0)
  } catch {
    return false
  }
}

/** Whether a commit, a push or a pull starts something the project brings. Without a project to read, nothing is said. */
export function gitRunsOwn(words: readonly string[], cwd: string | undefined): boolean {
  const events = hooksFor(CHANGES, words)
  if (cwd === undefined || events === undefined) return false
  try {
    const p = projectAt(cwd)
    if (!p) return false
    const out = words[1] === 'push' || words[1] === 'pull' || words[1] === 'fetch'
    return p.runs || (out && p.asks) || startsHook(p, events) || (goesInside(p, words) && !innerPlain(p, 0))
  } catch {
    return true
  }
}
