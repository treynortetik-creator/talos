import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'

// Where a case-folding file system is accepted (worker-policy.ts workerFolderProblem, worker-spec.ts). Alone in a file to keep worker-policy.ts under the size cap.

/**
 * The one OS the allowance below can ever apply on (a test says another). The allowance is per plan, never a switch of the process: a
 * supervisor on a Mac also plans CLI (tmux) threads, and those stay refused.
 */
export const hostOs = { platform: process.platform as string }

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)

/**
 * The folder sits on a file system that folds case (a Windows drive under WSL, ext4 with casefold, vfat, exfat, ntfs3, CIFS):
 * the same file answers to another spelling, so an exact-case fence or folder check does not hold. Tested part by part (a
 * case-folding mount sits under a case-sensitive root): a part whose name with its letters' case swapped is the same inode
 * folds. Parts without letters, and parts that are not there, are not judged (false).
 */
export const fsProbe = {
  /** The look at a path foldsCase makes; a test swaps it to run the planner on a Mac's case-folding temp folder. */
  stat: (p: string): { dev: number; ino: number } | null => {
    try {
      const st = statSync(p)
      return { dev: st.dev, ino: st.ino }
    } catch {
      return null
    }
  },
}

export function foldsCase(
  path: string,
  stat: (p: string) => { dev: number; ino: number } | null = fsProbe.stat,
): boolean {
  // part by part from the root: the first part whose name with its letters' case swapped is the same file folds case
  const parts = trimSlash(path)
    .split('/')
    .filter((x) => x !== '')
  let parent = ''
  for (const name of parts) {
    const here = `${parent}/${name}`
    const swapped = [...name].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('')
    if (swapped !== name) {
      const a = stat(here)
      const b = stat(`${parent}/${swapped}`)
      if (a && b && a.dev === b.dev && a.ino === b.ino) return true
    }
    parent = here
  }
  return false
}

/** The file system types a Mac's own disks are (`df -Y`): the only case-folding ones the Mac host takes. A stick, a share or a bought driver is not. */
export const MAC_OWN_FS = ['apfs', 'hfs'] as const

export const fsType = {
  /** The file system type of the volume a path is on (`df -Y`: apfs, hfs, exfat, msdos, smbfs ...), lower case; null when it cannot be read. A test swaps it. */
  of: (p: string): string | null => {
    try {
      const r = spawnSync('/bin/df', ['-Y', p], { encoding: 'utf8', timeout: 5000 })
      if (r.status !== 0) return null
      const line = (r.stdout.split('\n')[1] ?? '').trim()
      const m = /\s(\S+)\s+\d+\s+\d+\s+\d+\s+\d+%/.exec(line)
      return m?.[1] ? m[1].toLowerCase() : null
    } catch {
      return null
    }
  },
}

/**
 * Is this path on a case-folding file system, where this plan cannot take it? Only an SDK plan the Mac host's gate has passed
 * (`macHostSdk`: WorkerPlanRequest.macHost with sdk, set by macGate.plan after the seal and the app's sandbox profile for the folder)
 * may take it, only on a real darwin, and only on APFS or HFS+ (`df -Y` says which; unknown is refused). There the protection is not these exact-case rules: Seatbelt compares the disk's own spelling
 * (a rule for `sdk-host` refuses `SDK-HOST/x`, checked on APFS) and the guard hook lower-cases both sides (guards/rules.ts). Every other plan
 * (CLI, Linux, WSL) is refused, as before.
 */
export function caseFoldingRefused(path: string, macHostSdk = false): boolean {
  if (!foldsCase(path)) return false
  if (!(macHostSdk && hostOs.platform === 'darwin')) return true
  // a case-folding disk that is not the Mac's own (exFAT, FAT, SMB ...) or whose type is unknown: refused, as everywhere else
  const t = fsType.of(path)
  return t === null || !(MAC_OWN_FS as readonly string[]).includes(t)
}
