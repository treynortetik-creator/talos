// What keeps the commands of a project (project-start.ts) out of the folders its file tools are closed on: every command the session runs
// starts in the Mac's own sandbox (Seatbelt), under rules that allow everything but those folders and the Talos home (the messages of every
// thread, copies of files). What the owner attaches in a thread lies outside that home (worker/inbox.ts). Claude Code starts its commands through
// the shell CLAUDE_CODE_SHELL names, so that is a small file of ours, which starts the owner's shell in the lock. Hooks and tool servers do
// not go through it: our own tool server reads the notes `memory_lookup` gives.
//
// Claude Code's own sandbox is not used for this: at its most open it still puts the network behind a proxy and closes parts of `.git`. With
// the extra lock on (guards/os-sandbox.ts) it is on anyway, and closes the same folders by the session's Read rules: then there is no lock of
// ours, as the Mac takes no sandbox inside another.
//
// Nothing is taken on trust: every start tries the lock on the closed folders (`lockProblem`), and none happens when one opens. Without its
// file or the session's settings Claude Code would take another shell, so no command may change either. The Mac's twin is ProjectLock.swift; the rules both write are in
// packages/protocol/fixtures/projects.json.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ensureDir, writeFileAtomic } from '../fsutil.ts'
import { realName } from '../guards/os-sandbox-folder.ts'
import { realFileOrNull } from '../real-file.ts'
import { shq } from './thread-state-hook.ts'

const SANDBOX = '/usr/bin/sandbox-exec'
export const SHELL_ENV = 'CLAUDE_CODE_SHELL'

/** Browsers that lock their own helpers in, which no program in a sandbox can do. The helpers may leave ours for that; the browser stays in it. */
const BROWSERS = ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser'].map((n) => `/Applications/${n}.app`)
const HELPERS = `^/Applications/(Google Chrome|Chromium|Microsoft Edge|Brave Browser)\\.app/Contents/Frameworks/[^/]+\\.framework/Versions/[^/]+/Helpers/[^/]+\\.app/Contents/MacOS/[^/]+$`

const q = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&')}"`
const each = (word: string, paths: readonly string[]): string => paths.map((p) => `(${word} ${q(p)})`).join(' ')
const above = (path: string): string[] => {
  const out: string[] = []
  for (let d = dirname(path); d !== dirname(d); d = dirname(d)) out.push(d)
  return out
}

/**
 * The rules: everything is allowed but `closed` and the Talos `home`, by any name and wherever they would be moved. Only the app's own python
 * can be read in there: on a Mac without developer tools `python3` and `git` are in it (BundledPython.swift).
 */
export function lockText(closed: readonly string[], home: string): string {
  const all = [...closed, home]
  return `(version 1)
(allow default)
(allow process-exec* (literal "/bin/ps") (literal "/usr/bin/top") (with no-sandbox))
(allow process-exec* (regex #"${HELPERS}") (with no-sandbox))
(deny file-write* ${each('subpath', BROWSERS)})
(deny file-read* file-write* file-link ${each('subpath', all)})
(allow file-read-metadata ${each('literal', [home])})
(allow file-read* ${each('subpath', [join(home, 'python')])})
(deny file-write-unlink ${each('literal', [...new Set(all.flatMap(above))].sort())})
`
}

export type ProjectLock = {
  /** The file CLAUDE_CODE_SHELL names. */
  shell: string
  dir: string
  rulesFile: string
  rules: string
  script: string
  closed: string[]
}

const isShell = (p: string | undefined): p is string => {
  if (!p?.startsWith('/') || !['zsh', 'bash'].includes(basename(p))) return false
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The lock of one start; nothing is written. `closed`: project-start.ts `closedToProject`. */
export function projectLock(
  talosHome: string,
  thread: string,
  closed: readonly string[],
  env: Record<string, string | undefined>,
): ProjectLock {
  const home = realFileOrNull(talosHome) ?? talosHome
  const dir = join(home, 'workers', thread, 'shell')
  // the sandbox goes by where a place really is
  const places = [...new Set(closed.map((p) => realFileOrNull(p) ?? realName(p)))]
  const shell = [env[SHELL_ENV], env.SHELL].find(isShell) ?? '/bin/zsh'
  const rulesFile = join(dir, 'rules.sb')
  return {
    ...{ shell: join(dir, basename(shell)), dir, rulesFile, closed: [...places, home], rules: lockText(places, home) },
    script: `#!/bin/sh\nexec ${SANDBOX} -f ${shq(rulesFile)} ${shq(shell)} "$@"\n`,
  }
}

export function writeProjectLock(l: ProjectLock): void {
  ensureDir(l.dir)
  writeFileAtomic(l.rulesFile, l.rules, 0o600)
  writeFileAtomic(l.shell, l.script, 0o700)
}

/** Says `open` for each closed folder a command can list and when it can change the lock, and `runs` at the end. */
const TRY =
  'w=$1; shift; (: >> "$w") 2>/dev/null && echo open; for f; do ls "$f" >/dev/null 2>&1 && echo open; done; echo runs'

/** Why the project can't start: the lock, as written, does not hold on this Mac. Null: it holds. */
export function lockProblem(l: ProjectLock): string | null {
  const argv = ['-f', l.rulesFile, '/bin/sh', '-c', TRY, 'sh', l.shell, ...l.closed.filter((p) => existsSync(p))]
  const r = spawnSync(SANDBOX, argv, { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10_000 })
  return r.stdout === 'runs\n'
    ? null
    : "this Mac could not keep the agent's folder closed to this project; restart your Mac, then try again"
}

/** How a start tries the lock; tests replace it where they run in a sandbox themselves. */
export const lockProbe = { problem: lockProblem }
