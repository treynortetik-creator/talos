// Where the installed `claude` is: the first executable file named `claude` on PATH, the same lookup the live launch line uses.
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * `claude` on PATH, the same lookup the live launch line uses; with `userHome`, then the folder the official installer uses
 * (`<userHome>/.local/bin/claude`, an executable regular file once links are followed). This is the one resolver for "claude, auto":
 * readiness, Main's launch and the install's own final check all go through it, so "installed" means the same thing to each.
 */
export function resolveClaude(
  pathVar: string | undefined,
  isExec: (p: string) => boolean = defaultIsExec,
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
