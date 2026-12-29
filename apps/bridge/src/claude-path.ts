// Where the installed `claude` is: the first executable file named `claude` on PATH, the same lookup the live launch line uses.
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { mayRun } from './test-run.ts'

/**
 * `claude` on PATH, the same lookup the live launch line uses; with `userHome`, then the folder the official installer uses
 * (`<userHome>/.local/bin/claude`, an executable regular file once links are followed). This is the one resolver for "claude, auto":
 * readiness, Main's launch and the install's own final check all go through it, so "installed" means the same thing to each.
 */
export function resolveClaude(
  pathVar: string | undefined,
  isExec: (p: string) => boolean = (p) => defaultIsExec(p) && mayRun(p),
  userHome?: string,
): string | undefined {
  for (const dir of (pathVar ?? '').split(delimiter).filter(Boolean)) {
    const p = join(dir, 'claude')
    if (isExec(p)) return p
  }
  if (userHome) {
    const p = join(userHome, '.local', 'bin', 'claude')
    if (isExec(p)) return p
  }
  return undefined
}

export function defaultIsExec(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** A regular file with an execute bit set (the mode, not the permission check of `defaultIsExec`). */
export const isExecutableFile = (p: string): boolean => {
  try {
    const st = statSync(p)
    return st.isFile() && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/**
 * `auto` = `claude` on the launch PATH, else the installer's own folder under the launch HOME (claude-path.ts resolveClaude, the one
 * resolver for it); an absolute path must be an executable file.
 */
export function resolveOnPath(program: string, env: Record<string, string>): string | null {
  const name = program === 'auto' ? 'claude' : program
  if (name === 'claude') return resolveClaude(env.PATH, undefined, env.HOME) ?? null
  if (isAbsolute(name)) return isExecutableFile(name) ? name : null
  // tmux is no agent: a test may use the one that is there
  const fits = (p: string) => isExecutableFile(p) && (name === 'tmux' || mayRun(p))
  for (const dir of (env.PATH ?? '').split(delimiter)) if (dir && fits(join(dir, name))) return join(dir, name)
  return null
}
