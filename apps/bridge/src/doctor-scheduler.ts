// talos-app doctor's scheduler timer row (a Mac): scheduled jobs are on, but the launchd timer that starts them is not there or not
// loaded. A Mac set up from a copy of the owner's folders has Chronos's config and jobs and no timer, and nothing else said so.
// Reads files and asks launchd two read-only questions; changes nothing.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { BridgeEnv } from './config.ts'
import type { Check } from './doctor-checks.ts'
import { notOwnHome } from './own-home.ts'
import { tickBeating } from './schedules/chronos-adapter.ts'
import { launchdDoesNotKnow, runTool, TICK_LABEL, type ToolRun } from './schedules/restart-tick.ts'
import { REPO_DIR } from './version.ts'

const NAME = 'scheduler timer'
const readText = (p: string): string | undefined => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return undefined
  }
}

/** Seconds since the tick's last beat (`2026-10-05T09:00:00-0400`), or null when there is none to read. */
function beatAgeS(file: string, now: number): number | null {
  const at = Date.parse((readText(file) ?? '').trim().replace(/([+-]\d\d)(\d\d)$/, '$1:$2'))
  return Number.isNaN(at) ? null : Math.max(0, (now - at) / 1000)
}

/** The command that puts the timer in, true for whose Chronos this is (the kit's rule: kit/scripts/install-chronos-scope.sh). */
function fixCommand(record: string, plain: boolean): string {
  const bundled = join(REPO_DIR, 'apps', 'chronos')
  // a Chronos that is not this Talos's own is left alone by ./install.sh: its own installer puts its timer in
  if (record !== '' && record !== bundled && existsSync(join(record, 'install.sh')))
    return `bash "${join(record, 'install.sh')}"`
  return `./install.sh${plain && record === bundled ? '' : ' --reinstall-chronos'} in your Talos folder`
}

/** The row, or undefined when there is nothing to say: not a Mac, scheduling is off, no Chronos, or no job that the timer starts. */
export async function schedulerTimerCheck(
  env: Pick<BridgeEnv, 'userHome' | 'chronosConfig' | 'scheduler'>,
  o: {
    platform: NodeJS.Platform
    now: number
    raw: NodeJS.ProcessEnv
    /** Tests only: stands in for the real launchctl. */
    run?: ToolRun
  },
): Promise<Check | undefined> {
  if (o.platform !== 'darwin' || env.scheduler === 'off') return undefined
  const home = env.userHome || homedir()
  const full = (p: string) => (p === '~' || p.startsWith('~/') ? join(home, p.slice(1)) : p)
  const setting = (v: unknown, otherwise: string) => full(typeof v === 'string' && v !== '' ? v : otherwise)
  const cfgText = readText(full(env.chronosConfig || o.raw.CHRONOS_CONFIG || '~/.config/chronos/config.json'))
  if (cfgText === undefined) return undefined
  let on: number
  let chronosHome: string
  try {
    const cfg = JSON.parse(cfgText) as Record<string, unknown>
    chronosHome = setting(cfg.home_dir, '~/.chronos')
    const jobsText = readText(setting(cfg.jobs_file, '~/.config/chronos/jobs.json'))
    if (jobsText === undefined) return undefined
    // `headless: false`: a live session takes that job, never the timer
    on = (JSON.parse(jobsText) as Array<Record<string, unknown> | null>).filter(
      (j) => j?.enabled === true && j.headless !== false,
    ).length
  } catch {
    return {
      level: 'warn',
      name: NAME,
      detail:
        "Chronos's config or jobs list could not be read, so its timer was not checked. Fix the file, then run doctor again.",
    }
  }
  if (on === 0) return undefined
  const jobs = on === 1 ? '1 scheduled job is on' : `${on} scheduled jobs are on`

  const agents = o.raw.CHRONOS_LAUNCHAGENTS_DIR || join(home, 'Library', 'LaunchAgents')
  const there = existsSync(join(agents, `${TICK_LABEL}.plist`))
  // the real launchctl only for this user's own home: a pretend HOME's timer is not in this login session
  let loaded: boolean | undefined
  let off = false
  const domain = `gui/${process.getuid?.() ?? 0}`
  if (o.run || !notOwnHome(home)) {
    const run = o.run ?? runTool
    const [r, d] = await Promise.all([
      run('launchctl', ['print', `${domain}/${TICK_LABEL}`]),
      run('launchctl', ['print-disabled', domain]),
    ])
    loaded = r.status === 0 ? true : launchdDoesNotKnow(r) ? false : undefined
    // the installer's own test (chronos_timer_kept_out in kit/scripts/install-chronos-scope.sh); macOS before 13 says `true`
    off = d.status === 0 && /"io\.github\.chronos\.tick" => (disabled|true)\b/.test(d.stdout)
  }
  if (there && loaded === true && !off) return { level: 'ok', name: NAME, detail: `loaded; ${jobs}` }
  if (there && loaded === undefined && !off)
    return { level: 'ok', name: NAME, detail: `installed; ${jobs} (launchd could not be asked whether it is loaded)` }
  // no timer of Talos's, yet the tick keeps checking in: the owner starts it another way
  if (!there && loaded !== true && tickBeating(beatAgeS(join(chronosHome, 'chronos.beat'), o.now)))
    return { level: 'ok', name: NAME, detail: `not Talos's own, but the scheduler is checking in; ${jobs}` }

  const xdg = o.raw.XDG_CONFIG_HOME
  const record = (
    readText(join(xdg && isAbsolute(xdg) ? xdg : join(home, '.config'), 'talos', 'chronos-dir')) ?? ''
  ).trim()
  // turned off (launchctl disable): launchd refuses to load it, and the installer leaves it out, until it is turned on again
  if (off) {
    const install = there && loaded === true ? '' : `, then ${fixCommand(record, false)}`
    const stops = loaded === false ? 'so they do not run by themselves' : 'so they do not run after your next login'
    return {
      level: 'warn',
      name: NAME,
      detail: `${jobs}, but the scheduler's timer is turned off in launchd, ${stops}. Turn it on with: launchctl enable ${domain}/${TICK_LABEL}${install}`,
    }
  }
  if (there) {
    // the installer's note of a repair that was cut short: then a plain ./install.sh loads it (chronos_timer_unfinished, same script)
    const unfinished = existsSync(join(home, '.chronos', 'timer-restoring'))
    return {
      level: 'warn',
      name: NAME,
      detail: `${jobs}, but launchd has not loaded the scheduler's timer, so they do not run by themselves. Load it with: ${fixCommand(record, unfinished)}`,
    }
  }
  if (loaded === true)
    return {
      level: 'warn',
      name: NAME,
      detail: `${jobs}, but the scheduler's timer file is gone from ${agents}, so they stop running after your next login. Put it back with: ${fixCommand(record, true)}`,
    }
  const removed = existsSync(join(home, '.chronos', 'timer-removed'))
  return {
    level: 'warn',
    name: NAME,
    detail: `${jobs}, but the scheduler's timer is not on this Mac${removed ? " (it was taken out with Chronos's uninstaller)" : ''}, so they do not run by themselves. Put it back with: ${fixCommand(record, !removed)}`,
  }
}
