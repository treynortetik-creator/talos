// How Talos installs its own recorded clone's packages, and the doctor's check that the result has no shared files.
//
// pnpm normally fills node_modules with hard links to its store, so one file has several names (zod's index.cjs has over a hundred).
// With the extra lock on protected files, a thread working in another project can edit the file through another name, and the guard
// hook (or the talos-app server) then runs that edit outside the sandbox. `package-import-method=copy` gives each file its own
// storage. Only the clone Talos itself runs from is installed this way: a developer's worktree keeps pnpm's cheaper links.
// This file imports only node:fs and node:path: talos-app rollback loads it, and rollback must load when the clone's packages are missing.
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { say } from './owner-words.ts'

/** The one setting that makes pnpm copy files into node_modules instead of linking them. */
export const COPY_IMPORT_FLAG = '--config.package-import-method=copy'

/**
 * The install command `talos-app update` and `talos-app rollback` run in the recorded clone. The copy setting alone leaves an install
 * that is already linked as it is (pnpm only copies what it writes; checked on pnpm 10.33), so when any file in the clone's
 * node_modules still has another name the install is forced once, which rewrites every file as a copy. `bridgeDir` is the clone's
 * apps/bridge.
 */
export function cloneInstallArgv(bridgeDir?: string): string[] {
  const force = bridgeDir !== undefined && cloneHasSharedFile(bridgeDir)
  return ['pnpm', 'install', ...(force ? ['--force'] : []), '--frozen-lockfile', COPY_IMPORT_FLAG]
}

/** The same command as the words in a message. */
export function cloneInstallWords(bridgeDir?: string): string {
  return cloneInstallArgv(bridgeDir).join(' ')
}

/** The clone's own folder, from its apps/bridge. */
function cloneRoot(bridgeDir: string): string {
  return resolve(bridgeDir, '..', '..')
}

/**
 * What the owner runs to turn an installed clone's linked files into copies (--force: an up-to-date install would change nothing).
 * A clone installed by bun (no pnpm layout in node_modules) is told the bun command.
 */
export function cloneFixCommand(bridgeDir?: string): string {
  if (bridgeDir !== undefined && !existsSync(join(cloneRoot(bridgeDir), 'node_modules', '.pnpm')))
    return 'bun install --force --frozen-lockfile --ignore-scripts --backend=copyfile'
  return 'pnpm install --force --frozen-lockfile --config.package-import-method=copy'
}

type Scan = { checked: number; shared: number }

/**
 * Every file under the clone's node_modules (the root's, where pnpm and bun keep the real files, and the bridge's own), counting
 * those with more than one name. Symlinks are not followed: a workspace package is a link into the clone itself, and the store or
 * another project is only ever reached through a hard link, which is what is counted. `stopAtFirst` ends at the first shared file.
 */
function scanNodeModules(bridgeDir: string, stopAtFirst: boolean): Scan {
  const out: Scan = { checked: 0, shared: 0 }
  const walk = (dir: string): boolean => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return false
    }
    for (const n of names) {
      const p = join(dir, n)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(p)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (walk(p)) return true
      } else if (st.isFile()) {
        out.checked++
        if (st.nlink > 1) {
          out.shared++
          if (stopAtFirst) return true
        }
      }
    }
    return false
  }
  for (const nm of [join(cloneRoot(bridgeDir), 'node_modules'), join(bridgeDir, 'node_modules')]) if (walk(nm)) break
  return out
}

/** Whether any file in the clone's node_modules has another name (pnpm's links). Stops at the first one. */
export function cloneHasSharedFile(bridgeDir: string): boolean {
  return scanNodeModules(bridgeDir, true).shared > 0
}

const DOCTOR_NAME = 'node_modules links'

/**
 * Doctor row: null when there is no node_modules to look at; ok when every package file has one name; a warning when some have more
 * (pnpm's links), with the command that fixes it. `bridgeDir` is the bridge folder of the recorded clone.
 */
export function cloneLinksCheck(bridgeDir: string): { level: 'ok' | 'warn'; name: string; detail: string } | null {
  if (!existsSync(join(cloneRoot(bridgeDir), 'node_modules')) && !existsSync(join(bridgeDir, 'node_modules')))
    return null
  const s = scanNodeModules(bridgeDir, false)
  if (s.checked === 0) return null
  if (s.shared === 0)
    return { level: 'ok', name: DOCTOR_NAME, detail: `${s.checked} package files checked; each has its own storage` }
  return {
    level: 'warn',
    name: DOCTOR_NAME,
    detail: `Some of Talos's code files are shared with other projects on this ${say({ mac: 'Mac', linux: 'computer' })}. A thread working in one of them could change a shared file, and Talos would then run that change outside the lock. To fix it, run this in ${cloneRoot(bridgeDir)}: ${cloneFixCommand(bridgeDir)}`,
  }
}

/** The doctor's row, shown only with the extra lock on: without it nothing is fenced, and a developer's worktree keeps pnpm's links. */
export function cloneLinksDoctorRow(lockOn: boolean, bridgeDir: string): ReturnType<typeof cloneLinksCheck> {
  return lockOn ? cloneLinksCheck(bridgeDir) : null
}
