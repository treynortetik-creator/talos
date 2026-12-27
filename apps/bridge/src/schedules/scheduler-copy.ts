// Is the scheduler that runs on this Mac the one that comes with this Talos? launchd runs Chronos from a copy (~/.local/share/chronos)
// or from a checkout's own apps/chronos, and only apps/chronos/refresh-live.sh brings it up to date after an update. This file says
// when it is behind (`talos-app doctor`, the health of the schedules), and runs that script again: when the owner asks, and by itself
// once no job is running after a refresh that had to be put off (the script's note, chronos-refresh-pending). Reading changes nothing.
import { spawn } from 'node:child_process'
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { HealthIssueT } from '@talos-app/protocol'
import { waitChild } from '../child-wait.ts'
import type { Check } from '../doctor-checks.ts'
import { notOwnHome } from '../own-home.ts'
import { REPO_DIR } from '../version.ts'
import { TICK_LABEL } from './restart-tick.ts'
import { testRootOf } from './test-root.ts'

/** The folders install.sh copies; the script's own comparison (copy_differs) reads the same ones. */
const FOLDERS = ['bin', 'lib', 'ui', 'hooks', 'examples']
/** Fits, with Restart's own tool calls after it, inside what the app waits for an answer (RESTART_SCHEDULER_ANSWER_MS). */
export const UPDATE_ANSWER_MS = 18_000

export type CopyEnv = {
  userHome: string
  /** This Talos's checkout. Tests pass their own. */
  repo?: string
  /** CHRONOS_CONFIG, when the bridge was given one. */
  config?: string
  /** Where XDG_CONFIG_HOME, CHRONOS_LAUNCHAGENTS_DIR and TALOS_VENDOR_DIR are read. */
  raw?: Record<string, string | undefined>
}
/**
 * `current`: it runs this Talos's files. `behind`: it does not, since `since` (when its files were last written).
 * `gone` names the recorded folder when that is not there any more: then nobody can tell whose it was, so an update leaves it alone.
 */
export type SchedulerCopy = { state: 'current' } | { state: 'behind'; since: string; gone?: string }

const text = (p: string): string => {
  try {
    return readFileSync(p, 'utf8').trim()
  } catch {
    return ''
  }
}
const real = (p: string): string | undefined => {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}
const isFile = (p: string) => statSync(p, { throwIfNoEntry: false })?.isFile() === true

/** Both folders hold the same files with the same bytes, Python's cache aside. */
function sameTree(a: string, b: string): boolean {
  const names = (d: string) =>
    readdirSync(d)
      .filter((n) => n !== '__pycache__')
      .sort()
  try {
    const list = names(a)
    if (list.join('\0') !== names(b).join('\0')) return false
    return list.every((n) => {
      const [x, y] = [join(a, n), join(b, n)]
      const [s, t] = [statSync(x), statSync(y)]
      if (s.isDirectory() || t.isDirectory()) return s.isDirectory() && t.isDirectory() && sameTree(x, y)
      return s.size === t.size && readFileSync(x).equals(readFileSync(y))
    })
  } catch {
    return false
  }
}

const where = (e: CopyEnv) => {
  const raw = e.raw ?? process.env
  const xdg = raw.XDG_CONFIG_HOME
  const home = e.userHome || homedir()
  return {
    home,
    raw,
    shipped: join(e.repo ?? REPO_DIR, 'apps', 'chronos'),
    agents: raw.CHRONOS_LAUNCHAGENTS_DIR || join(home, 'Library', 'LaunchAgents'),
    talos: join(xdg && isAbsolute(xdg) ? xdg : join(home, '.config'), 'talos'),
  }
}

/** The Chronos under launchd, when Talos set it up (the kit's rule, chronos_record_is_ours); undefined when there is none or it is not Talos's. */
function talosScheduler(e: CopyEnv) {
  const { home, raw, shipped, talos, agents } = where(e)
  const plist = text(join(agents, `${TICK_LABEL}.plist`))
  const runs = /<string>([^<]+)\/bin\/chronos-tick\.sh<\/string>/.exec(plist)?.[1]
  const record = text(join(talos, 'chronos-dir'))
  if (!runs || !isAbsolute(record)) return undefined

  const ours = real(shipped)
  const recorded = real(record)
  const vendor = join(raw.TALOS_VENDOR_DIR || join(home, '.local', 'share', 'talos'), 'chronos')
  const gone = recorded === undefined && record.endsWith('/apps/chronos')
  const talosCheckout =
    recorded?.endsWith('/apps/chronos') === true && isFile(join(recorded, '..', '..', 'kit', 'install.sh'))
  // the clone an older kit made; one the owner changed is theirs to keep, and they were told so (old-clone.sh)
  const oldClone =
    recorded !== undefined && recorded === real(vendor) && text(join(talos, 'chronos-old-clone-told')) === ''
  if (!(gone || talosCheckout || oldClone || (recorded !== undefined && recorded === ours))) return undefined

  const copy = join(home, '.local', 'share', 'chronos')
  const at = real(runs)
  // its folder is gone: whose it was, only the path says
  if (at === undefined) return runs === record || runs === copy ? { at, ours, shipped, record, gone } : undefined
  if (at !== real(copy) && at !== recorded && at !== ours) return undefined
  return { at, ours, shipped, record, gone }
}

export const schedulerIsTalos = (e: CopyEnv): boolean => talosScheduler(e) !== undefined

/** undefined: nothing to say. No Chronos under launchd, or one that is not Talos's. */
export function schedulerCopy(e: CopyEnv): SchedulerCopy | undefined {
  const found = talosScheduler(e)
  if (found?.at === undefined) return undefined // the tick has nothing to run: the health check on its beat says that
  const { at, ours, shipped, record, gone } = found
  if (at === ours || FOLDERS.every((d) => sameTree(join(shipped, d), join(at, d)))) return { state: 'current' }
  const since = statSync(join(at, 'lib', 'chronoslib.py'), { throwIfNoEntry: false }) ?? lstatSync(at)
  return { state: 'behind', since: since.mtime.toISOString(), ...(gone ? { gone: record } : {}) }
}

const behindWords = (c: { since: string }) =>
  `Your scheduler is behind: it did not get the last Talos update. Its files are from ${c.since.slice(0, 10)}.`
/** An update never takes over a scheduler whose folder is gone; the owner can say so. */
const TAKE_OVER = './install.sh --reinstall-chronos'

/**
 * The health issue. It goes under `version_unsupported`, a code every relay and app already reads (a new one would cost an older
 * relay the whole snapshot). No `fix` means the app offers its Update button, which sends `restart_scheduler`.
 */
export function behindIssue(c: SchedulerCopy | undefined): HealthIssueT | null {
  if (c?.state !== 'behind') return null
  return {
    code: 'version_unsupported',
    severity: 'warn',
    text: behindWords(c),
    fix: c.gone
      ? `The folder it was set up from is gone, so Talos leaves it alone. At the Mac, run \`${TAKE_OVER}\` in your Talos folder. Your jobs are kept.`
      : null,
    schedule_id: null,
    since: c.since,
  }
}

/** `talos-app doctor`'s row, or undefined when there is nothing to say. */
export function schedulerVersionCheck(e: CopyEnv, platform: NodeJS.Platform): Check | undefined {
  if (platform !== 'darwin') return undefined
  const c = schedulerCopy(e)
  if (!c) return undefined
  const name = 'scheduler version'
  if (c.state === 'current') return { level: 'ok', name, detail: 'the one that comes with this Talos' }
  const detail = c.gone
    ? `${behindWords(c)} It was set up from ${c.gone}, which is gone, so updates leave it alone. Let this Talos take it over (jobs kept) with: ${TAKE_OVER} in your Talos folder`
    : `${behindWords(c)} Update it with: bash "${join(where(e).shipped, 'refresh-live.sh')}"`
  return { level: 'warn', name, detail }
}

/** The whole of that file, as apps/chronos/named-launcher.sh writes it (chronos_named_launcher): change both. */
const STARTER = [
  '#!/bin/bash',
  '# Starts the Talos scheduler, so that macOS shows it as "Talos" (written by the Chronos installer).',
  'exec /bin/bash "$@"',
  '',
].join('\n')

/**
 * launchd starts the scheduler through the small file "Talos" beside its plists (apps/chronos/named-launcher.sh), and that is gone or
 * can't be run, or holds something else: no schedule runs until the script has put it right. launchd has no fallback of its own, so this is asked for here.
 */
export function starterGone(e: CopyEnv): boolean {
  const { agents } = where(e)
  const at = join(agents, 'Talos')
  if (!text(join(agents, `${TICK_LABEL}.plist`)).includes(`<string>${at}</string>`)) return false
  try {
    accessSync(at, constants.X_OK)
    if (lstatSync(at).isFile() && readFileSync(at, 'utf8') === STARTER) return false
  } catch {
    // gone, or not to be run
  }
  const c = schedulerCopy(e)
  return c !== undefined && !(c.state === 'behind' && c.gone)
}

/** The script put a refresh off and it was this checkout's, or launchd has nothing to start: it wants to be run once no job is running. */
export function updatePending(e: CopyEnv): boolean {
  const { shipped, talos } = where(e)
  const note = text(join(talos, 'chronos-refresh-pending'))
  return (note !== '' && note === real(shipped)) || starterGone(e)
}

/** refresh-live.sh takes over a lock older than this: the run that made it is dead. */
const LOCK_STALE_MS = 10 * 60_000

/** A refresh holds the script's lock right now (`refresh.lock` in Chronos's home), whoever started it: the tick must be left alone. */
export function updateRunning(e: CopyEnv): boolean {
  const { home } = where(e)
  let dir = ''
  try {
    const v = JSON.parse(text(e.config ?? join(home, '.config', 'chronos', 'config.json')))?.home_dir
    if (typeof v === 'string') dir = v
  } catch {
    // no config, or not JSON: Chronos's own folder
  }
  const at = dir ? dir.replace(/^~(?=\/|$)/, () => home) : join(home, '.chronos')
  try {
    return Date.now() - statSync(join(at, 'refresh.lock')).mtimeMs < LOCK_STALE_MS
  } catch {
    return false
  }
}

/** Runs the script and gives the one line it said, or null when it was still going after `answerMs` (it then finishes by itself). */
export type RefreshRun = (
  script: string,
  env: Record<string, string>,
  answerMs: number,
  args?: readonly string[],
) => Promise<string | null>

/** In a session of its own and never killed from here: it has its own deadlines, and a stop halfway would leave half a copy. */
export const runRefresh: RefreshRun = async (script, env, answerMs, args = []) => {
  const child = spawn('/bin/bash', [script, ...args], { env, stdio: ['ignore', 'pipe', 'ignore'], detached: true })
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    out += d
  })
  const end = await waitChild(child, { deadlineMs: answerMs })
  child.unref()
  if (end.how === 'deadline') return null
  return end.how === 'error' ? 'The scheduler update could not be started.' : out.trim()
}

/**
 * `updated`: the script finished, its installer too. `current`: it had nothing to do, or stopped without a word, and the files are this
 * Talos's. `busy`: a refresh is still going, so the tick must not be touched. `not`: put off, failed or left alone; `text` says which.
 */
export type UpdateResult = { how: 'updated' | 'current' | 'busy' | 'not'; text: string }

/** The lines that say the script went all the way (line A, and the older kit's clone that was moved). Any other line is not success. */
const DONE = /^(The scheduler was updated too\.|Your scheduler now runs from the copy that comes with Talos\.)/
const OTHER_RUN = "The scheduler wasn't updated this time (another update was doing it)."
export const STILL_UPDATING = 'The scheduler is still updating. Check again in a minute.'

/** What the scheduler's own scripts are told, beside what the bridge gives them. */
function scriptEnv(e: CopyEnv, given: Record<string, string>): Record<string, string> {
  const { home, raw } = where(e)
  const env: Record<string, string> = { ...given, HOME: home }
  for (const k of ['XDG_CONFIG_HOME', 'CHRONOS_LAUNCHAGENTS_DIR', 'TALOS_VENDOR_DIR', 'TALOS_PYTHON']) {
    const v = raw[k]
    if (v) env[k] = v
  }
  return env
}

/**
 * This Talos's own scheduler is set up, and its timer is not on this Mac: "Remove Talos from this Mac" took it out and Talos was opened
 * again (launchd-off-all.ts), or an uninstall did. The jobs are all there, and launchd has no file to load.
 */
export function timerOut(e: CopyEnv): boolean {
  const { home, shipped, talos, agents } = where(e)
  const record = text(join(talos, 'chronos-dir'))
  const ours = real(shipped)
  return (
    ours !== undefined &&
    isAbsolute(record) &&
    real(record) === ours &&
    isFile(e.config ?? join(home, '.config', 'chronos', 'config.json')) &&
    lstatSync(join(agents, `${TICK_LABEL}.plist`), { throwIfNoEntry: false }) === undefined
  )
}

/** How long ago (s) Chronos's uninstaller took the timer out, by the note it leaves; undefined: no note. */
export function timerOutAgeS(e: CopyEnv): number | undefined {
  const note = statSync(join(where(e).home, '.chronos', 'timer-removed'), { throwIfNoEntry: false })
  return note && Math.max(0, Math.floor((Date.now() - note.mtimeMs) / 1000))
}

/** Puts that timer back with Chronos's own installer, which keeps the config and the jobs. Null: it is still at it. */
export async function putTimerBack(
  e: CopyEnv,
  o: { env: Record<string, string>; answerMs?: number; run?: RefreshRun },
): Promise<boolean | null> {
  const { home, shipped } = where(e)
  if (!o.run && (testRootOf(undefined) !== undefined || notOwnHome(home))) return false
  const args = ['--quiet']
  try {
    const c = JSON.parse(text(e.config ?? join(home, '.config', 'chronos', 'config.json')))
    // the installer makes the folder it is not told of
    if (typeof c.workspace === 'string' && c.workspace)
      args.push(
        '--workspace',
        c.workspace.replace(/^~(?=\/|$)/, () => home),
      )
    if (Number.isInteger(c.ui_port)) args.push('--port', String(c.ui_port))
  } catch {
    return false // a config that can't be read runs no schedule
  }
  const env = scriptEnv(e, { ...o.env, ...(e.config ? { CHRONOS_CONFIG: e.config } : {}) })
  const said = await (o.run ?? runRefresh)(join(shipped, 'install.sh'), env, o.answerMs ?? UPDATE_ANSWER_MS, args)
  return said === null ? null : !timerOut(e)
}

/**
 * Brings the scheduler up to this checkout. Success needs both: the script says it finished, and the files that run are this Talos's.
 * The files alone prove nothing: the installer copies them first, and can then fail to load the tick.
 */
export async function updateScheduler(
  e: CopyEnv,
  o: { env: Record<string, string>; answerMs?: number; unseen?: boolean; run?: RefreshRun },
): Promise<UpdateResult> {
  const { home, shipped } = where(e)
  // the real script only for this user's own scheduler: never from a test, never for a pretend home
  if (!o.run && (testRootOf(undefined) !== undefined || notOwnHome(home)))
    return { how: 'not', text: "Talos won't update the scheduler here: this bridge's home folder is not your own." }
  const env = scriptEnv(e, { ...o.env, ...(o.unseen ? { CHRONOS_OLD_CLONE_UNSEEN: '1' } : {}) })
  const said = await (o.run ?? runRefresh)(join(shipped, 'refresh-live.sh'), env, o.answerMs ?? UPDATE_ANSWER_MS)
  if (said === null || said.startsWith(OTHER_RUN)) return { how: 'busy', text: STILL_UPDATING }
  const current = schedulerCopy(e)?.state === 'current'
  if (current && DONE.test(said)) return { how: 'updated', text: 'The scheduler was updated.' }
  if (current && !said) return { how: 'current', text: 'The scheduler is up to date.' }
  return {
    how: 'not',
    text:
      said && !DONE.test(said)
        ? said
        : "The scheduler wasn't updated. ~/.config/talos/chronos-refresh.log on your Mac says why.",
  }
}
