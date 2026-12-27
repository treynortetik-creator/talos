// The owner let a new Mac take over, and this is the old one. On the server's exact answer about the key this Mac uses (relay-client.ts
// `Moved`), it is written down here and everything of Talos's is turned off the way "Remove Talos from this Mac" does it: agent, threads and
// schedules stop, nothing is deleted. While the note stands and the key is still that one, nothing here starts them again: not the
// background helper, not its install, not an update. A join that this Mac makes afterwards takes the note away.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type BridgeEnv, paths } from './config.ts'
import { removeFile, writeJsonAtomic } from './fsutil.ts'
import { readKeyPublic } from './keys.ts'
import type { Logger } from './log.ts'
import type { Moved } from './relay-client.ts'
import { isMacAppHome } from './supervisor/mac-main.ts'
import { ourAppOpen, recordedAppPath } from './supervisor/main-mac-wiring.ts'
import { runTool } from './supervisor/proc.ts'

/** Read by the Mac app too (MovedAway.swift): change both. */
export const MOVED_AWAY_FILE = 'moved-away.json'
/** `at` and `name`: when the agent went, and what the new Mac calls itself; absent when the server did not say. */
export type MovedAway = { v: 1; key_id: string; at?: string; name?: string }

export const MOVED_AWAY_LINE =
  'talos-app: your agent moved to another Mac, so nothing of it is started here. Open Talos on this Mac to see what you can do.'

/** The note, while this Mac still has the key it is about. */
export function movedAway(home: string): MovedAway | undefined {
  try {
    const m = JSON.parse(readFileSync(join(home, MOVED_AWAY_FILE), 'utf8')) as MovedAway | null
    return m?.v === 1 && m.key_id === readKeyPublic(paths(home).bridgeKey)?.keyId ? m : undefined
  } catch {
    return undefined
  }
}

export const forgetMovedAway = (home: string): void => removeFile(join(home, MOVED_AWAY_FILE))

export function noteMovedAway(home: string, m: Moved): void {
  const { key_id, at, name } = m
  writeJsonAtomic(join(home, MOVED_AWAY_FILE), { v: 1, key_id, ...(at ? { at } : {}), ...(name ? { name } : {}) })
}

/** What the command below gets of this process's environment: nothing that names a session, so it runs as the Mac's own. */
const KEEP = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']
const OURS = /^(CHRONOS_|TALOS_VENDOR_DIR$|TALOS_PYTHON$)/

/** In a session of its own: it ends the helper this bridge runs under. */
function turnOff(env: BridgeEnv): Promise<number | null> {
  const given = Object.entries(process.env).filter(([k]) => KEEP.includes(k) || OURS.test(k))
  const cli = join(import.meta.dirname, 'cli.ts')
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--no-env-file', cli, 'supervise', 'launchd', 'off', '--all', '--moved'], {
      env: { ...Object.fromEntries(given), TALOS_APP_HOME: env.home },
      detached: true,
      stdio: 'ignore',
    })
    child.once('error', () => done(null)).once('exit', done)
    child.unref()
  })
}

/** Longer than the app or the helper takes to end the agent. */
const STILL_HERE_MS = 60_000

/** Opens the app of this install without bringing it to the front, when it is closed: it stops what it finds, and says where the agent is. */
async function openClosedApp(home: string): Promise<void> {
  const app = recordedAppPath(paths(home).status)
  const ps = await runTool(['/bin/ps', '-axo', 'pid=,uid=,comm='], {}, 5_000)
  if (app && ps.ok && !ourAppOpen(ps.out, process.getuid?.() ?? -1, app))
    await runTool(['/usr/bin/open', '-g', app], {})
}

/**
 * What the live bridge does with the answer. It comes again at every redial, so an "off" that did not get everything is tried again then.
 * Off a Mac, and for a home that is not the app's, the supervisor reads the note and stops (supervisor/cli.ts).
 */
export function movedAwayHere(
  env: BridgeEnv,
  log: Logger,
  off = turnOff,
  stillHere: () => Promise<void> = () => new Promise((r) => setTimeout(r, STILL_HERE_MS).unref()),
  openApp = openClosedApp,
): (m: Moved) => void {
  let running = false
  return (m) => {
    try {
      if (!movedAway(env.home)) noteMovedAway(env.home, m)
    } catch (e) {
      log.error('the move to another Mac could not be written down', { error: (e as Error).message })
      return // without the note a restart would start it all again: the next redial tries again
    }
    if (running || process.platform !== 'darwin' || !isMacAppHome(env.home, env.userHome)) return
    running = true
    log.warn('your agent moved to another Mac: turning Talos off here')
    void off(env).then(async (code) => {
      if (code !== 0) log.warn('Talos is not all off here yet', { code })
      // The helper took this bridge along. Still here after a while: the agent runs in a window that only the app can end, and it may be closed.
      await stillHere()
      await openApp(env.home).catch(() => {})
      running = false
    })
  }
}
