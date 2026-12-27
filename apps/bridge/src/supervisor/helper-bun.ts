// Which bun the background helper's LaunchAgent starts (#2428). launchd runs the program by the path in the plist, with nobody there to
// look for another, so the path must outlive a bun upgrade: Homebrew's versioned folder goes at the next upgrade's cleanup, its link stays.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import { BUN_FLOOR, bunAtLeast } from '../bun-floor.ts'
import { realFileOrNull } from '../real-file.ts'

/** `<prefix>/Cellar/<formula>/<version>/bin/bun`: a path that lasts until Homebrew's next cleanup. */
const CELLAR_BUN = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/bun$/

export const isVersionedBun = (path: string): boolean => CELLAR_BUN.test(path)

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * The version the bun at `path` prints, or undefined when it does not run or prints none. Nothing of this process's environment goes to it.
 * One that gives no answer in time is asked once more, for longer: right after an update macOS checks each new program at its first start,
 * and with several waiting that took over 5 s.
 */
export function versionOf(path: string, waitsMs: readonly number[] = [5000, 15_000]): string | undefined {
  for (const timeout of waitsMs) {
    const r = spawnSync(path, ['--version'], { encoding: 'utf8', timeout, cwd: '/', env: {}, stdio: 'pipe' })
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') continue
    const v = r.status === 0 ? r.stdout.trim() : ''
    return /^\d+\.\d+\.\d+/.test(v) ? v : undefined
  }
  return undefined
}

/** Where bun is kept by a path that outlives an upgrade: the places the Mac app looks too (GuardsRefresh.bunCandidates). */
export const bunCandidates = (userHome: string): string[] => [
  '/opt/homebrew/bin/bun',
  '/usr/local/bin/bun',
  join(userHome, '.bun/bin/bun'),
]

/**
 * The bun to record and its version, given the one running the install: that one, unless its path is Homebrew's versioned folder or it
 * is older than Talos supports. Then the first that meets the minimum: Homebrew's own links to it, then `candidates`. With none, a
 * helper on a bun that is too old is better than no helper: Homebrew's link to one, which the owner's upgrade of it leaves in place
 * and makes the new one, else the running one. The install and the doctor name what is wrong with it.
 */
export function lastingBun(
  running: string,
  runningVersion: string,
  candidates: readonly string[],
): { bun: string; version: string } {
  const itself = { bun: running, version: runningVersion }
  const cellar = CELLAR_BUN.exec(running)
  const newEnough = bunAtLeast(runningVersion, BUN_FLOOR)
  if (!cellar && newEnough) return itself
  const [, prefix = '', formula = ''] = cellar ?? []
  const links = cellar ? [join(prefix, 'bin/bun'), join(prefix, 'opt', formula, 'bin/bun')] : []
  const self = realFileOrNull(running)
  let tooOldLink: typeof itself | undefined
  for (const c of [...links, ...candidates]) {
    if (!isProgram(c)) continue
    // a link to the running bun needs no run: a busy Mac must not flip the answer, which would restart the helper
    const version = self !== null && realFileOrNull(c) === self ? runningVersion : versionOf(c)
    if (version === undefined) continue
    if (bunAtLeast(version, BUN_FLOOR)) return { bun: c, version }
    if (links.includes(c)) tooOldLink ??= { bun: c, version }
  }
  // a running bun that is new enough is not given up for an older one
  return newEnough ? itself : (tooOldLink ?? itself)
}

export type HelperBunState = { level: 'ok' | 'warn' | 'FAIL'; detail: string }

/** What is wrong with the bun an installed helper starts, and the command that sets it up again (`fix`). */
export function helperBunState(bun: string, fix: string): HelperBunState {
  if (!isProgram(bun))
    return {
      level: 'FAIL',
      detail: `the background helper starts ${bun}, and that program is not there, so it cannot start again after a crash or a restart. Run ${fix}`,
    }
  const v = versionOf(bun)
  if (v === undefined)
    return {
      level: 'warn',
      detail: `the background helper starts ${bun}, and that program did not say its version. If ${bun} --version fails, install bun again, then run ${fix}`,
    }
  if (!bunAtLeast(v, BUN_FLOOR))
    return {
      level: 'FAIL',
      detail: `the background helper starts ${bun}, version ${v}, older than ${BUN_FLOOR}, the oldest Talos supports. Upgrade bun, then run ${fix}`,
    }
  if (isVersionedBun(bun))
    return {
      level: 'warn',
      detail: `the background helper starts ${bun} (${v}), a folder the next Homebrew upgrade of bun removes; after that it cannot start again. Run ${fix}. If this line stays, run brew link bun and that command again`,
    }
  return { level: 'ok', detail: `${bun} (${v})` }
}
