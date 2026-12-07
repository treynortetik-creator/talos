// Is the Talos Mac app RUNNING the agent in this folder right now? The app writes its folder as `agent_dir` in
// ~/Library/Application Support/Talos/desktop.json (an absolute path, or one that starts with ~), and its supervisor holds an exclusive
// flock on `<desktop.json>.agent.lock` (Supervisor.swift `lockPath`: configPath + ".<name>.lock", name "agent") for as long as it runs the
// agent there. A second `talos-app start` (or start-talos.sh) would take over the shared bridge.pid and stop the app's bridge, so start
// refuses, but only while that lock is held: with the app quit, deleted or never started, the desktop.json that is left behind says
// nothing. `--even-with-app` (or TALOS_EVEN_WITH_APP=1 for start-talos.sh) starts anyway. On Linux there is no app and no such file.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJsonFile } from './fsutil.ts'

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export const desktopJsonPath = (userHome: string) =>
  join(userHome, 'Library', 'Application Support', 'Talos', 'desktop.json')
/** The bridge home the Mac app runs: desktop.json's `env.TALOS_APP_HOME`, else ~/.config/talos/app. */
export function macAppHome(userHome: string): string {
  const file = readJsonFile<{ env?: { TALOS_APP_HOME?: unknown } }>(desktopJsonPath(userHome))
  const set = file?.env?.TALOS_APP_HOME
  const raw = typeof set === 'string' && set !== '' ? set : join(userHome, '.config', 'talos', 'app')
  return resolve(raw === '~' ? userHome : raw.startsWith('~/') ? join(userHome, raw.slice(2)) : raw)
}
/** The app's lock for the main agent: `<desktop.json>.agent.lock`. */
export const agentLockPath = (userHome: string) => `${desktopJsonPath(userHome)}.agent.lock`

/** The folder the app manages, as the app wrote it, or undefined (no app, no file, unreadable, no agent_dir). */
export function appManagedDir(userHome: string): string | undefined {
  const file = desktopJsonPath(userHome)
  try {
    if (!existsSync(file)) return undefined
    const j = JSON.parse(readFileSync(file, 'utf8')) as { agent_dir?: unknown }
    const d = j && typeof j === 'object' ? j.agent_dir : undefined
    if (typeof d !== 'string' || d === '') return undefined
    return d === '~' || d.startsWith('~/') ? join(userHome, d.slice(1)) : d
  } catch {
    return undefined
  }
}

type Flock = (fd: number, op: number) => number
let flockFn: Flock | null | undefined
/** libc's flock through bun:ffi (macOS and Linux), or null when it cannot be loaded. */
export async function loadFlock(): Promise<Flock | null> {
  if (flockFn !== undefined) return flockFn
  try {
    const { dlopen, FFIType } = await import('bun:ffi')
    const lib = dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    })
    flockFn = (fd, op) => lib.symbols.flock(fd, op) as number
  } catch {
    flockFn = null
  }
  return flockFn
}

/**
 * Whether another process holds the lock file now: true (held), false (free, or no lock file), or undefined (cannot tell). A shared,
 * non-blocking flock is tried and dropped at once; the app's exclusive hold is what makes it fail.
 */
export async function lockHeld(lockPath: string): Promise<boolean | undefined> {
  if (!existsSync(lockPath)) return false
  const flock = await loadFlock()
  if (!flock) return undefined
  const { openSync, closeSync, constants } = await import('node:fs')
  let fd: number
  try {
    fd = openSync(lockPath, constants.O_RDONLY)
  } catch {
    return undefined
  }
  try {
    const LOCK_SH = 1
    const LOCK_NB = 4
    const LOCK_UN = 8
    if (flock(fd, LOCK_SH | LOCK_NB) === 0) {
      flock(fd, LOCK_UN)
      return false
    }
    return true
  } finally {
    closeSync(fd)
  }
}

/**
 * The plain line start refuses with when the app is running `dir` (desktop.json names it and the app's lock is held, or cannot be
 * tested), else undefined.
 */
export async function appManagedMessage(dir: string, userHome: string): Promise<string | undefined> {
  const managed = appManagedDir(userHome)
  if (!managed || real(managed) !== real(dir)) return undefined
  if ((await lockHeld(agentLockPath(userHome))) === false) return undefined
  return `The Talos app is running the agent in ${dir}. Stop it from the app's menu first (starting it here would stop the app's agent), or start anyway with --even-with-app.`
}
