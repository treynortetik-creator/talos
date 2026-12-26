// The python3 and git the bridge may run, decided from paths alone (G2). On a Mac without Apple's command line tools,
// /usr/bin/python3 and /usr/bin/git are stubs: running one opens the "install the developer tools?" dialog. So no candidate is
// ever run to test it. TALOS_PYTHON is the Mac app's bundled python3. Twin of kit/scripts/_talos_py.sh: keep them the same.
import { spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants, lstatSync, openSync, readSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

type Env = Record<string, string | undefined>

const isExecutableFile = (p: string) => {
  try {
    if (!statSync(p).isFile()) return false
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The Mac app's stand-in for git (Resources/python-agent/git), first on PATH on a Mac without the tools: it hands over to a real git or
 * says that there is none, and never opens the dialog. It is no git itself, so looking for one passes over it.
 */
const isGitStandIn = (p: string): boolean => p.endsWith('/agent-bin/git')

function onPath(name: string, env: Env): string | undefined {
  for (const d of (env.PATH ?? '').split(delimiter)) {
    if (!d || !isAbsolute(d)) continue
    const p = join(d, name)
    if (!isGitStandIn(p) && isExecutableFile(p)) return p
  }
  return undefined
}

/** The same file by inode (a link, or `/usr/bin//python3`): resolving it runs nothing. */
function sameFile(a: string, b: string): boolean {
  if (a === b) return true
  try {
    const x = statSync(a)
    const y = statSync(b)
    return x.ino === y.ino && x.dev === y.dev
  } catch {
    return false
  }
}

const SHIM_CACHE = new Map<string, boolean>()

/**
 * `p` is Apple's stub: /usr/bin/python3 or /usr/bin/git (or a link to either, or another spelling of it) on a Mac with no command line
 * tools. `xcode-select -p` is a real tool and never opens the dialog; a Mac with no xcode-select on PATH counts as having no tools.
 * TALOS_TEST_SHIM_PYTHON / TALOS_TEST_SHIM_GIT name the stub instead, for tests only, and stand for a Mac. Cached per path and PATH:
 * the answer does not change while the bridge runs. The app's stand-in for git counts as the stub while there is no real git behind it.
 */
export function isShim(p: string, env: Env = process.env, platform: string = process.platform): boolean {
  if (isGitStandIn(p)) return !hasRealGit(env, platform)
  const key = [p, env.PATH, env.TALOS_TEST_SHIM_PYTHON, env.TALOS_TEST_SHIM_GIT, platform].join('\0')
  const known = SHIM_CACHE.get(key)
  if (known !== undefined) return known
  const stubs = [env.TALOS_TEST_SHIM_PYTHON || '/usr/bin/python3', env.TALOS_TEST_SHIM_GIT || '/usr/bin/git']
  const match = stubs.find((s) => sameFile(p, s))
  let shim = false
  if (match !== undefined) {
    const testStub = !!env.TALOS_TEST_SHIM_PYTHON || !!env.TALOS_TEST_SHIM_GIT
    if (platform === 'darwin' || testStub) {
      const tool = onPath('xcode-select', env)
      // no xcode-select at all means no tools; one that cannot run (a spawn error) is no evidence, so it fails OPEN
      const r =
        tool === undefined ? undefined : spawnSync(tool, ['-p'], { stdio: 'ignore', env: env as NodeJS.ProcessEnv })
      shim = r === undefined || (r.error === undefined && r.status !== 0)
    }
  }
  SHIM_CACHE.set(key, shim)
  return shim
}

/** TALOS_PYTHON when it is an executable file, else the python3 on PATH unless it is the stub; undefined when there is none. */
export function talosPython(env: Env = process.env, platform: string = process.platform): string | undefined {
  const t = env.TALOS_PYTHON
  if (t && isAbsolute(t) && isExecutableFile(t)) return t
  const p = onPath('python3', env)
  return p && !isShim(p, env, platform) ? p : undefined
}

const ENV_PYTHON = '#!/usr/bin/env python3\n'

/** `script` starts with the env-python3 shebang (its first bytes are read, nothing is run). */
function isEnvPythonScript(script: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(script, 'r')
    const head = Buffer.alloc(ENV_PYTHON.length)
    return readSync(fd, head, 0, head.length, 0) === head.length && head.toString('latin1') === ENV_PYTHON
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * How to start `bin`. With TALOS_PYTHON set (the Mac app's python, on a Mac without the developer tools) an env-python3 script is run
 * by that interpreter itself, not by whatever `python3` the child's PATH finds, and the child is told it too. Anything else: as given.
 */
export function appPythonLaunch(
  bin: string,
  args: string[],
  childEnv: Record<string, string>,
  source: Env = process.env,
): { cmd: string; args: string[]; env: Record<string, string> } {
  const python = source.TALOS_PYTHON
  if (!python || !isAbsolute(python) || !isExecutableFile(python) || !isEnvPythonScript(bin))
    return { cmd: bin, args, env: childEnv }
  return { cmd: python, args: [bin, ...args], env: { ...childEnv, TALOS_PYTHON: python } }
}

/** The path of a real git (not the stub) on PATH, or undefined. Callers also look for a `.git` where they use it (`gitDirAbove`). */
export function realGit(env: Env = process.env, platform: string = process.platform): string | undefined {
  const g = onPath('git', env)
  return g && !isShim(g, env, platform) ? g : undefined
}

export const hasRealGit = (env: Env = process.env, platform: string = process.platform): boolean =>
  realGit(env, platform) !== undefined

/**
 * The word every plain git call of the bridge starts with: `git`, or, where that is Apple's stub, a path with nothing at it, so the call
 * ends the way it does with no git installed (/var/empty is macOS's own empty folder, which only root can write).
 */
export function gitWord(env: Env = process.env, platform: string = process.platform): string {
  const g = onPath('git', env)
  return g && isShim(g, env, platform) ? '/var/empty/git' : 'git'
}

/** The folder at or above `dir` holding a `.git` (folder or worktree file), found with lstat, never by running git. */
export function gitDirAbove(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (lstatSync(join(d, '.git'), { throwIfNoEntry: false })) return d
    if (dirname(d) === d) return undefined
  }
}
