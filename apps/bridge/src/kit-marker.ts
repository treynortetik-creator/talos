// Whether the root ./install.sh has put the Talos kit into an agent folder. The bridge's own install
// (apps/bridge/scripts/install.sh) writes only .mcp.json, so a folder can have the bridge and none of Talos. A plain Claude
// Code folder is still a supported choice (docs/SETUP.md "Connect your Mac", `talos-app adopt`): `start --no-kit` and adopt record it in the
// bridge home, never in the folder (adopt promises to change only .mcp.json and the app hooks there).
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile, writeJsonAtomic } from './fsutil.ts'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const isFile = (p: string) => statSync(p, { throwIfNoEntry: false })?.isFile() === true
const isDir = (p: string) => statSync(p, { throwIfNoEntry: false })?.isDirectory() === true

/**
 * The kit stamps .talos-version and its CLAUDE.md comes with it (install.sh); a stamp without a CLAUDE.md is not a kit. A
 * folder from kit 1.x has no stamp: it counts by the same shape install.sh's is_v1_kit reads: CLAUDE.md, memory/, hooks/ and
 * scripts/ with one file only the kit ships (SETUP-INTERVIEW.md, APPLE-NOTES.md, hooks/_talos_common.py or scripts/talos-jobs.py).
 * Links are followed, as install.sh's -f and -d do.
 */
export function hasTalosKit(agentDir: string): boolean {
  if (oldKitVersion(agentDir)) return true
  if (!isFile(join(agentDir, 'CLAUDE.md'))) return false
  if (isFile(join(agentDir, '.talos-version'))) return true
  return hasFourNames(agentDir) && (hasKitFile(agentDir) || isFile(join(agentDir, 'scripts', 'talos-jobs.py')))
}

const hasFourNames = (agentDir: string) =>
  isFile(join(agentDir, 'CLAUDE.md')) && ['memory', 'hooks', 'scripts'].every((d) => isDir(join(agentDir, d)))

const hasKitFile = (agentDir: string) =>
  ['SETUP-INTERVIEW.md', 'APPLE-NOTES.md', join('hooks', '_talos_common.py')].some((f) => isFile(join(agentDir, f)))

/**
 * An owner's own project that has CLAUDE.md, memory/, hooks/ and scripts/ but no file of the kit. These four names used to pass for
 * kit 1.x (#2210), so adopt connected such a folder without recording it as plain: start still takes it, and records it then.
 */
export const isOwnFourNames = (agentDir: string): boolean => hasFourNames(agentDir) && !hasTalosKit(agentDir)

/**
 * A kit 1.x copy that was never stamped: a VERSION file, hooks/ and one of the kit's own files (SETUP-INTERVIEW.md, APPLE-NOTES.md or
 * hooks/_talos_common.py). install.sh's is_v1_kit (scripts/install-old-kit.sh) reads the same, so a VERSION file and hooks/ alone,
 * which any project has, are not enough. The version in that file, or undefined.
 */
export function oldKitVersion(agentDir: string): string | undefined {
  const v = join(agentDir, 'VERSION')
  if (!isFile(v) || !isDir(join(agentDir, 'hooks'))) return undefined
  if (!hasKitFile(agentDir)) return undefined
  try {
    return readFileSync(v, 'utf8').trim().split('\n')[0]?.slice(0, 40) || 'unknown'
  } catch {
    return undefined
  }
}

/** What start refuses with and doctor fails on. ./install.sh refuses a non-empty folder, so the kit means a new folder. */
export const noKitMessage = (agentDir: string) =>
  `This folder has no Talos kit: run ${join(REPO, 'install.sh')} --agent-dir <a new folder> for an agent with the full Talos kit, or start with --no-kit to connect ${agentDir} as a plain Claude Code folder`

/** doctor for a plain folder on purpose (Pantheon 2026-11-19): a warning, not a failure. */
export const plainFolderWarning = (agentDir: string) =>
  `no Talos kit in ${agentDir} (a plain Claude Code folder, by --no-kit or talos-app adopt): replies rely only on the talos-app server's instructions, with no CLAUDE.md, memory or hooks from Talos`

/** The bridge home's list of agent folders connected without the kit on purpose. */
export const plainFoldersPath = (home: string) => join(home, 'plain-folders.json')

const real = (dir: string) => {
  try {
    return realpathSync(dir)
  } catch {
    return resolve(dir)
  }
}

function recorded(home: string): string[] {
  const f = readJsonFile<{ folders?: unknown }>(plainFoldersPath(home))
  return Array.isArray(f?.folders) ? f.folders.filter((x): x is string => typeof x === 'string') : []
}

/** Whether `start --no-kit` or `adopt` connected this folder as a plain Claude Code folder. */
export function isPlainFolder(home: string, agentDir: string): boolean {
  return recorded(home).includes(real(agentDir))
}

/** Remembers a folder connected without the kit on purpose, so doctor warns instead of failing and start needs no flag. */
export function recordPlainFolder(home: string, agentDir: string): void {
  const all = recorded(home)
  const dir = real(agentDir)
  if (all.includes(dir)) return
  writeJsonAtomic(plainFoldersPath(home), { folders: [...all, dir] })
}
