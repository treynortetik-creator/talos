// The rest of `talos-app supervise launchd off --all` (Remove Talos from this Mac): the scheduler and a relay on this Mac stop and leave the
// login items too. Nothing of the owner's is deleted: jobs, history, messages and keys stay where they are.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CliIO } from '../cli-main.ts'
import type { BridgeEnv } from '../config.ts'
import { type LaunchctlRunner, readOr } from '../relay-local-core.ts'
import { LABEL, PLIST_NAME } from '../relay-local-launchd.ts'
import { TICK_LABEL } from '../schedules/restart-tick.ts'
import { type CopyEnv, runRefresh, schedulerIsTalos } from '../schedules/scheduler-copy.ts'
import { REPO_DIR } from '../version.ts'

/** Longer than an uninstall takes: two short launchctl calls and a few files. */
const UNINSTALL_MS = 40_000
/** Longer than a server on this Mac takes to end (10 s). */
const GONE_MS = 15_000

/** The Mac app asks "Turn your schedules on again?" once at its next start while this is in the Talos home, and takes it away first. */
export const ASK_SCHEDULES_FILE = 'ask-schedules-on'
function noteToAsk(home: string): void {
  try {
    writeFileSync(join(home, ASK_SCHEDULES_FILE), '', { mode: 0o600 })
  } catch {
    // no question then; Schedules has the button
  }
}

/** Is a job of the owner's turned on? */
function hasJobsOn(userHome: string, config: string | undefined): boolean {
  const full = (p: string) => p.replace(/^~(?=\/|$)/, () => userHome)
  try {
    const c = JSON.parse(readFileSync(full(config || '~/.config/chronos/config.json'), 'utf8'))
    const jobs = JSON.parse(readFileSync(full(c.jobs_file || '~/.config/chronos/jobs.json'), 'utf8'))
    return Array.isArray(jobs) && jobs.some((j) => j?.enabled === true)
  } catch {
    return false
  }
}

export type OffAllDeps = {
  /** Runs apps/chronos/uninstall.sh; a test stands in for it. */
  uninstallScheduler?: (script: string) => Promise<unknown>
  /** Runs `talos-app relay-local off`. */
  relayOff?: () => Promise<number>
  raw?: CopyEnv['raw']
}

/** True when nothing of Talos's is left in the login items besides the helper. Each part is tried, also when one before it failed. */
export async function offOthers(
  env: BridgeEnv,
  io: CliIO,
  o: {
    userHome: string
    unitDir: string
    target: string
    ctl: LaunchctlRunner
    deps: OffAllDeps
    keepServer?: boolean
  },
): Promise<boolean> {
  let ok = true
  const { deps } = o
  /** Stopping takes a moment, and launchd lists the job until then. */
  const gone = async (label: string) => {
    const loaded = async () => (await o.ctl(['print', `${o.target}/${label}`])).code === 0
    for (const until = io.now() + GONE_MS; await loaded(); await io.sleep(500)) if (io.now() >= until) return false
    return true
  }
  const raw = deps.raw ?? process.env
  const plist = join(raw.CHRONOS_LAUNCHAGENTS_DIR || o.unitDir, `${TICK_LABEL}.plist`)
  if (existsSync(plist)) {
    if (!schedulerIsTalos({ userHome: o.userHome, raw }))
      io.out('Left the scheduler alone: Talos did not set it up on this Mac.')
    else {
      const run =
        deps.uninstallScheduler ??
        ((script: string) => runRefresh(script, process.env as Record<string, string>, UNINSTALL_MS))
      if (hasJobsOn(o.userHome, env.chronosConfig)) noteToAsk(env.home)
      await run(join(REPO_DIR, 'apps/chronos/uninstall.sh'))
      if (!(await gone(TICK_LABEL)) || existsSync(plist)) {
        ok = false
        io.err('talos-app supervise launchd: the scheduler could not be stopped.')
      } else {
        // Chronos's note that the owner took the timer out (~/.chronos/timer-removed) stays: no install and no update puts it back, only the owner
        io.out('The scheduler is stopped. Your schedules are kept.')
      }
    }
  }
  if (o.keepServer) return ok // the agent moved: the Mac it is on now may work with the server on this one
  const relay = join(o.unitDir, PLIST_NAME)
  // another Talos folder's relay is not this one's to stop
  if (readOr(relay).includes(`<string>${join(env.home, 'relay-local/data')}</string>`)) {
    await (deps.relayOff ?? (async () => (await import('../relay-local.ts')).cmdRelayLocal(env, ['off'], io)))()
    if (existsSync(relay) || !(await gone(LABEL))) {
      ok = false
      io.err('talos-app supervise launchd: the Talos server on this Mac could not be stopped.')
    }
  }
  return ok
}
