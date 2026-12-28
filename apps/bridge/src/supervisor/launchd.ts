// `talos-app supervise launchd install|status|off` (`off --all`: the scheduler and a relay on this Mac too, launchd-off-all.ts; with `--moved` that relay stays on): the supervisor as a LaunchAgent in the user's GUI domain, so Main, the thread
// sessions and an SDK Main keep running when the Mac app quits (the app does not own the supervisor; launchd does). The shape is
// the relay's (relay-local-launchd.ts): an idempotent install (same text, no reload), logs under ~/Library/Logs/Talos, launchctl
// injected so a test never reaches the real one. Nothing secret is written: the plist holds the Talos home and a PATH.
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bunTooOld } from '../bun-floor.ts'
import type { CliIO } from '../cli-main.ts'
import type { BridgeEnv } from '../config.ts'
import { MOVED_AWAY_LINE, movedAway } from '../moved-away.ts'
import { notOwnHome, notOwnHomeLine, passwdHome } from '../own-home.ts'
import { realFileSync } from '../real-file.ts'
import { BOOTOUT_UNDER_WAY, type LaunchctlRunner, noControl, readOr, runCtl, writeAtomic } from '../relay-local-core.ts'
import { validAppPath } from '../status-file.ts'
import { homeFor } from '../test-run.ts'
import { lockHolder } from './cli.ts'
import { bunCandidates, type HelperBunState, helperBunState, lastingBun, versionOf } from './helper-bun.ts'
import { type OffAllDeps, offOthers } from './launchd-off-all.ts'
import { SUPERVISOR_FILES } from './lock.ts'
import { isMacAppHome, macAppHome, readSupervisorConfig } from './main-config.ts'
import { auditTo } from './second-owner.ts'

export const SUPERVISE_LABEL = 'com.talos.supervise'
export const SUPERVISE_PLIST = `${SUPERVISE_LABEL}.plist`
/** The hand-made agent that supervises a second Talos home on some Macs. It is left alone unless it serves the same home. */
export const STAND_IN_LABEL = 'com.talos.fleet-supervise'
/** The old agent is given this long to go (launchd's label, then the supervisor's lock) before the new one is started. */
export const GONE_WAIT_MS = 30_000
/** How long install waits, after a kickstart, for the helper's process or lock to show. */
export const KICKSTART_WAIT_MS = 5_000
/** Folders a LaunchAgent cannot read without a macOS privacy prompt nobody sees: bun started from there hangs silently. */
export const PRIVACY_FOLDERS = ['Downloads', 'Desktop', 'Documents']

export type SuperviseLaunchdDeps = {
  platform?: string
  launchctl?: LaunchctlRunner
  uid?: number
  /** The user's home: ~/Library/LaunchAgents, ~/Library/Logs/Talos and the privacy folders are named from it. */
  userHome?: string
  /** The LaunchAgents folder. */
  unitDir?: string
  logDir?: string
  /** The bun running this install (the agent gets a lasting path to it, see lastingBun) and the bridge's cli.ts the agent runs. */
  bun?: string
  /** That bun's version, and where else to look for one. */
  runningVersion?: string
  bunCandidates?: readonly string[]
  cli?: string
  /** The real user's home (the passwd entry, never $HOME): only an install whose plist is under it may replace a job loaded from elsewhere. */
  realHome?: string
  /** True while a supervisor holds supervisor.lock for this home. */
  lockHeld?: (home: string) => boolean
  /** Where external volumes are mounted (`/Volumes`); a test points it at a temp folder. */
  volumesRoot?: string
  /** Tests only: stands in for the real launchctl, home guard and all (so the guard is proved without ever running launchctl). */
  realLaunchctl?: LaunchctlRunner
  /** What `off --all` runs besides launchctl. */
  offAll?: OffAllDeps
}

const xml = (label: string, v: string): string =>
  noControl(label, v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const unxml = (v: string): string =>
  v.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&')
const abs = (label: string, v: string): string => {
  if (!isAbsolute(v)) throw new Error(`${label} is not an absolute path (${v}); launchd does not search PATH`)
  return xml(label, v)
}

/** The bin folders a login shell would give: where claude (~/.local/bin), bun and Homebrew put programs. */
export function agentPath(userHome: string, bun: string): string {
  const dirs = [
    join(userHome, '.local/bin'),
    join(userHome, '.bun/bin'),
    resolve(bun, '..'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  return [...new Set(dirs)].join(':')
}

/** Set in the plist an `--app` install writes: this helper was put there for the Mac app's home, and stops itself if that home moves. */
export const APP_MARK = 'TALOS_SUPERVISE_APP'

/**
 * The Mac app's bundle id (Info.plist.template). Without it macOS names this login item after the person on the app's signing
 * certificate (#1388). It counts only while the bun started here is signed by the same team as the app: the bundled one is.
 */
const APP_BUNDLE_KEY = `
  <key>AssociatedBundleIdentifiers</key>
  <string>app.talos.desktop</string>`

export type SuperviseUnitInput = {
  bun: string
  cli: string
  home: string
  path: string
  logDir: string
  /** Written by the app's own install: the helper follows the app's home (see APP_MARK). */
  app?: boolean
}

export function supervisePlist(i: SuperviseUnitInput): string {
  const bun = abs('bun', i.bun)
  const cli = abs('cli', i.cli)
  const home = abs('home', i.home)
  const logs = abs('logDir', i.logDir)
  const path = xml('PATH', i.path)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SUPERVISE_LABEL}</string>${i.app ? APP_BUNDLE_KEY : ''}
  <!-- Only paths live in this file: the supervisor reads its settings from supervisor.json in the Talos home. -->
  <key>ProgramArguments</key>
  <array>
    <string>${bun}</string>
    <string>--no-env-file</string>
    <string>${cli}</string>
    <string>supervise</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TALOS_APP_HOME</key>
    <string>${home}</string>
    <key>PATH</key>
    <string>${path}</string>${
      i.app
        ? `
    <key>${APP_MARK}</key>
    <string>1</string>`
        : ''
    }
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restarted after a crash; a supervisor that exits 0 (another one owns this home, or it was stopped) is left stopped. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <!-- A Main and thread sessions in tmux keep running when the agent stops (this setting). An SDK Main and the SDK threads run inside
       the supervisor itself and stop with it. -->
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logs}/supervise.out.log</string>
  <key>StandardErrorPath</key>
  <string>${logs}/supervise.err.log</string>
</dict>
</plist>
`
}

/** The names of the environment variables a plist sets (its EnvironmentVariables dict). */
export function plistEnvKeys(text: string): string[] {
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? ''
  return [...block.matchAll(/<key>([^<]*)<\/key>/g)].map((m) => unxml(m[1] ?? ''))
}

/** The Talos home a plist's TALOS_APP_HOME names, or undefined. */
export function plistHome(text: string): string | undefined {
  const m = /<key>TALOS_APP_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1]
  return m === undefined ? undefined : unxml(m)
}

function plistArgs(text: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? ''
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1] ?? ''))
}

/** The program a plist starts (its first ProgramArguments entry), or undefined. */
export const plistBun = (text: string): string | undefined => plistArgs(text)[0]

/** Whether the bun a helper's plist starts will still start it, and the install command that puts it right (the app's own with --app). */
export function plistBunState(text: string): HelperBunState | undefined {
  const bun = plistBun(text)
  const app = plistEnvKeys(text).includes(APP_MARK) ? ' --app' : ''
  return bun === undefined ? undefined : helperBunState(bun, `talos-app supervise launchd install${app}`)
}

/** The script a plist runs: the argument just before `supervise` in its ProgramArguments, or undefined. */
export function plistCli(text: string): string | undefined {
  const args = plistArgs(text)
  const at = args.lastIndexOf('supervise')
  return at > 0 ? args[at - 1] : undefined
}

const real = (p: string): string => {
  try {
    return realFileSync(p)
  } catch {
    return resolve(p)
  }
}
export const sameHome = (a: string, b: string) => real(a) === real(b)

/** The privacy folder `path` is inside, or undefined. */
export function privacyFolderOf(path: string, userHome: string): string | undefined {
  const p = real(path)
  for (const f of PRIVACY_FOLDERS) {
    for (const root of new Set([join(userHome, f), join(real(userHome), f)]))
      if (p === root || p.startsWith(root + sep)) return root
  }
  return undefined
}

/**
 * On the app's home: which runtime the supervise will use (readSupervisorConfig, the same read it makes), so the owner can tell that
 * it hosts Main only on the SDK. On `cli` the app's own pane is Main and the helper starts none.
 */
function runtimeLine(home: string, userHome: string): string {
  const c = readSupervisorConfig(home, userHome, undefined, () => {})
  if ('error' in c) return `runtime it will use: unknown (${c.error})`
  return c.runtime === 'sdk'
    ? 'runtime it will use: sdk (the background helper hosts Main)'
    : "runtime it will use: cli (the app's own pane is Main; the background helper hosts no Main)"
}

/** What `off` truthfully says stops: an SDK Main and SDK threads live inside the supervisor, a tmux Main and threads do not. */
function offLines(home: string, userHome: string): string[] {
  const kept = 'Kept: the Talos home and everything in it.'
  const c = readSupervisorConfig(home, userHome, undefined, () => {})
  if ('error' in c)
    return [
      kept,
      `The helper could not read its settings (${c.error}), so which of Main and the thread sessions stop is not known.`,
    ]
  if (c.runtime === 'sdk')
    return [
      kept,
      'The SDK Main and the SDK threads stop with it; a Main in tmux keeps running (talos-app supervise stop stops that one).',
    ]
  return [kept, 'Main and the thread sessions keep running; only the background helper stops.']
}

/**
 * #1393: an old kit's helper is not this app's, and nobody can turn it off by hand any more: its home is gone, or it has no mark
 * and runs another checkout. The app replaces it as well (see setAsideOldHelper).
 */
function isOldKitHelper(plist: string, home: string, cli: string, volumesRoot: string): boolean {
  const served = plistHome(plist)
  if (served === undefined || sameHome(served, home)) return false
  // a home on a volume that is not mounted right now is not gone: the volume may be back at the next login
  const onVolume = served.startsWith(volumesRoot + sep) ? served.slice(volumesRoot.length + 1).split(sep)[0] : undefined
  const unmounted = onVolume !== undefined && onVolume !== '' && !existsSync(join(volumesRoot, onVolume))
  if (!unmounted && !existsSync(served)) return true
  const theirs = plistCli(plist)
  return !plistEnvKeys(plist).includes(APP_MARK) && theirs !== undefined && real(theirs) !== real(cli)
}

/** The one plain line an --app install prints when it replaced an older helper (the app shows it to the owner). */
export const OLD_HELPER_REPLACED_LINE = 'Replaced an older Talos background helper; the old setup was saved.'

/**
 * Keeps the old helper's plist OUTSIDE LaunchAgents (launchd must never list it): `<logs>/old-helpers/com.talos.supervise.<date-time>.plist`,
 * to the second so a later replace never overwrites it. Writes one audit line naming the copy; never deletes anything.
 */
function setAsideOldHelper(logs: string, oldPlist: string, home: string): void {
  const stamp = new Date().toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '')
  const keep = join(logs, 'old-helpers', `${SUPERVISE_LABEL}.${stamp}.plist`)
  mkdirSync(dirname(keep), { recursive: true })
  writeAtomic(keep, oldPlist, 0o644)
  try {
    mkdirSync(home, { recursive: true })
    auditTo(join(home, SUPERVISOR_FILES.log))('old_helper_replaced', {
      why: `served ${plistHome(oldPlist)}; plist kept as ${keep}`,
      old_home: plistHome(oldPlist) ?? '',
      copy: keep,
    })
  } catch {
    // the replace goes on; the kept plist says it too
  }
}

/** The bun an install puts in the plist. When none new enough was found the helper is set up all the same, and the owner is told. */
function bunToRecord(deps: SuperviseLaunchdDeps, userHome: string, io: Pick<CliIO, 'out'>): string {
  const { bun, version } = lastingBun(
    deps.bun ?? process.execPath,
    deps.runningVersion ?? Bun.version,
    deps.bunCandidates ?? bunCandidates(userHome),
  )
  const tooOld = bunTooOld(version)
  if (tooOld !== undefined) io.out(tooOld)
  return bun
}

/** `off`'s first line when launchd has the helper of another home. The Mac app looks for its first words (SuperviseAgent.foreignHelperPrefix) and says it as it is. */
export const FOREIGN_HELPER_LINE = 'The background helper belongs to another Talos folder, so it was left on.'

/**
 * The bun inside the Mac app, for a helper the app sets up: macOS names a login item after whoever signed its program, and only this one is
 * signed with the app, so only with it does macOS say Talos (#1388). Undefined when the app has none, it does not run or is too old, or the
 * app itself lies where launchd cannot read it or will not find it again (a privacy folder, macOS's own temporary place for a new download).
 */
export function appBun(bundle: string | undefined, userHome: string): string | undefined {
  const app = validAppPath(bundle)
  if (!app || app.includes('/AppTranslocation/')) return undefined
  const bun = join(app, 'Contents/Helpers/bun')
  if (privacyFolderOf(bun, userHome) !== undefined) return undefined
  const version = existsSync(bun) ? versionOf(bun) : undefined
  return version !== undefined && bunTooOld(version) === undefined ? bun : undefined
}

export async function cmdSuperviseLaunchd(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  deps: SuperviseLaunchdDeps = {},
): Promise<number> {
  const [sub, ...flags] = args
  if (sub !== 'install' && sub !== 'status' && sub !== 'off') {
    io.err('talos-app supervise launchd: say install, status or off')
    return 2
  }
  const known = sub === 'install' ? ['--replace', '--app'] : sub === 'off' ? ['--all', '--moved'] : []
  const bad = flags.find((f) => !known.includes(f))
  if (bad !== undefined) {
    io.err(
      `talos-app supervise launchd: unknown ${bad} (${known.length ? `${sub} takes ${known.join(' and ')}` : `${sub} takes no flags`})`,
    )
    return 2
  }
  const replace = flags.includes('--replace')
  const app = flags.includes('--app')
  if ((deps.platform ?? process.platform) !== 'darwin') {
    io.err('talos-app supervise launchd: LaunchAgents are a Mac thing')
    return 1
  }
  const userHome = deps.userHome ?? env.userHome ?? homedir()
  const unitDir = deps.unitDir ?? join(homeFor('login items', userHome), 'Library/LaunchAgents')
  const logs = deps.logDir ?? join(homeFor('logs', userHome), 'Library/Logs/Talos')
  const path = join(unitDir, SUPERVISE_PLIST)
  const standInPath = join(unitDir, `${STAND_IN_LABEL}.plist`)
  // the user database's home, never $HOME (under Bun, userInfo() follows $HOME); unreadable: the old answer, so the guard fails open
  const realHome = deps.realHome ?? passwdHome() ?? userInfo().homedir
  // the real launchctl changes a login session only for the passwd user's own home (#2077's class; status only reads)
  if (!deps.launchctl && sub !== 'status' && notOwnHome(userHome, realHome)) {
    io.err(notOwnHomeLine('talos-app supervise launchd', userHome))
    return 1
  }
  const ctl = deps.launchctl ?? deps.realLaunchctl ?? ((a: readonly string[]) => runCtl(['launchctl', ...a]))
  const target = `gui/${deps.uid ?? process.getuid?.() ?? 501}`
  const svc = `${target}/${SUPERVISE_LABEL}`
  const standIn = `${target}/${STAND_IN_LABEL}`
  const home = env.home
  const lockHeld = deps.lockHeld ?? ((h: string) => lockHolder(h) !== null)
  const loaded = async (label: string) => (await ctl(['print', label])).code === 0
  const pidOf = async (label: string) => {
    const r = await ctl(['print', label])
    return r.code === 0 ? (/^\s*pid = (\d+)/m.exec(r.stdout)?.[1] ?? null) : undefined
  }
  // #1277: the label is global to the user, a plist file is not. Only an install whose plist is the REAL user's
  // (~/Library/LaunchAgents of the passwd entry, never $HOME) may replace a job loaded from another file (a scratch plist, even a deleted
  // one); every other HOME (a scratch one, a test, a sandbox) leaves that job alone.
  const isOwners = real(path) === real(join(realHome, 'Library/LaunchAgents', SUPERVISE_PLIST))
  /** The plist file the loaded job came from, when it differs from this caller's plist; undefined when it matches or is not said. */
  const loadedElsewhere = async (): Promise<string | undefined> => {
    const from = /^\s*path = (.+)$/m.exec((await ctl(['print', svc])).stdout)?.[1]?.trim()
    return from !== undefined && real(from) !== real(path) ? from : undefined
  }
  const refuseForeign = (from: string, what: string) =>
    io.err(
      `talos-app supervise launchd: ${SUPERVISE_LABEL} is loaded from another LaunchAgent file (${from}), not ${path}; this Talos home is not the user's own, so ${what} nothing was changed.`,
    )
  const fail = (what: string, code: number | null) => `launchctl ${what} failed (exit ${code})`
  /** Waits until launchd has dropped `label` and no supervisor holds the lock of `lockHome` (a copy that started meanwhile
   *  would find the lock taken, exit 0 and, by KeepAlive's rule, never be started again). Null: no copy starts, so the lock does not matter. */
  const waitFree = async (label: string, lockHome: string | null = home): Promise<boolean> => {
    const until = io.now() + GONE_WAIT_MS
    for (;;) {
      if (!(await loaded(label)) && (lockHome === null || !lockHeld(lockHome))) return true
      if (io.now() >= until) return false
      await io.sleep(500)
    }
  }

  if (sub === 'status') {
    const mine = await pidOf(svc)
    const served = plistHome(readOr(path))
    const out: string[] = []
    if (mine === undefined && served === undefined) out.push('background helper: not installed')
    else if (mine === undefined) out.push('background helper: installed but not loaded')
    else
      out.push(`background helper: ${mine === null ? 'stopped (loaded, no process running)' : `running, pid ${mine}`}`)
    if (mine === null) {
      // a supervise whose settings never read stops itself with exit 0 (KeepAlive would only spin); say why it is down
      const c = readSupervisorConfig(home, userHome, undefined, () => {})
      if ('error' in c)
        out.push(
          `settings cannot be read: ${c.error}; the helper stopped itself and starts again at the next install (the app asks at each launch) once the file is fixed`,
        )
    }
    if (served !== undefined) out.push(`home it serves: ${served}`)
    if (served !== undefined && !sameHome(served, home))
      out.push(`note: this shell's Talos home is ${home}, not the one the agent serves`)
    const bunState = plistBunState(readOr(path))
    if (bunState !== undefined && bunState.level !== 'ok') out.push(`note: ${bunState.detail}`)
    if (isMacAppHome(home, userHome)) out.push(runtimeLine(home, userHome))
    const other = await pidOf(standIn)
    if (other !== undefined) {
      const h = plistHome(readOr(standInPath))
      out.push(`also running: ${STAND_IN_LABEL} for ${h ?? 'an unknown home'}${other ? ` (pid ${other})` : ''}`)
    }
    for (const l of out) io.out(l)
    return mine === undefined ? 1 : 0
  }

  if (sub === 'off') {
    // the helper goes last, and also when another part would not stop
    const others = flags.includes('--all')
      ? await offOthers(env, io, {
          userHome,
          unitDir,
          target,
          ctl,
          deps: deps.offAll ?? {},
          moved: flags.includes('--moved'),
        })
      : true
    const offPlist = readOr(path)
    const offFrom = (await loaded(svc)) ? await loadedElsewhere() : undefined
    if (offFrom !== undefined && !isOwners) {
      io.err(FOREIGN_HELPER_LINE)
      refuseForeign(offFrom, 'off would stop the helper that is not this home’s;')
      return 1
    }
    let gone = true
    if (await loaded(svc)) {
      const r = await ctl(['bootout', svc])
      if (r.code !== 0 && r.code !== BOOTOUT_UNDER_WAY) {
        io.err(`talos-app supervise launchd: ${fail('bootout', r.code)}; the LaunchAgent was left as it is.`)
        return 1
      }
      // the helper ends its agent first, and launchd lists it until then: whoever asks next must not find it still there
      gone = await waitFree(svc, null)
    }
    rmSync(path, { force: true })
    if (!gone) {
      io.err(
        `talos-app supervise launchd: the background helper was still stopping after ${GONE_WAIT_MS / 1000} seconds. Its LaunchAgent is removed.`,
      )
      return 1
    }
    if (flags.includes('--moved')) await (await import('../browser/wiring.ts')).closeLeftBrowser(env).catch(() => {}) // the pages of an agent that is elsewhere
    io.out('The background helper is stopped and its LaunchAgent is removed.')
    for (const l of offLines(plistHome(offPlist) ?? home, userHome)) io.out(l)
    return others ? 0 : 1
  }

  // ---- install ----
  if (movedAway(home)) {
    io.err(MOVED_AWAY_LINE)
    return 1
  }
  const ownBun = app ? appBun(env.appBundle, userHome) : undefined
  const bun = ownBun ?? bunToRecord(deps, userHome, io)
  const cli = deps.cli ?? resolve(dirname(fileURLToPath(import.meta.url)), '../cli.ts')
  for (const [what, p] of [
    ['this checkout', cli],
    ['the Talos home', home],
  ] as const) {
    const bad = privacyFolderOf(p, userHome)
    if (bad !== undefined) {
      io.err(
        `talos-app supervise launchd: ${what} (${p}) is inside ${bad}. macOS hides that folder from background programs, so the agent would hang without a message. Move it somewhere else (for example ~/Talos) and run this again.`,
      )
      return 1
    }
  }
  if (!existsSync(cli)) {
    io.err(`talos-app supervise launchd: ${cli} is not there`)
    return 1
  }
  const unit = (b: string) => supervisePlist({ bun: b, cli, home, path: agentPath(userHome, b), logDir: logs, app })
  let text: string
  try {
    text = unit(bun)
  } catch (e) {
    io.err(`talos-app supervise launchd: ${(e as Error).message}`)
    return 1
  }

  // one label, one home: another home's helper is not booted out by a plain install. The one exception is the app's own helper
  // (its plist carries APP_MARK) whose home is no longer the app's: it follows the app, by the same steps as --replace.
  const servedNow = plistHome(readOr(path))
  const staleAppHelper =
    app &&
    servedNow !== undefined &&
    plistEnvKeys(readOr(path)).includes(APP_MARK) &&
    !isMacAppHome(servedNow, userHome, 'darwin')
  const oldPlist = readOr(path)
  const oldKitHelper = app && isOldKitHelper(oldPlist, home, cli, deps.volumesRoot ?? '/Volumes')
  if (servedNow !== undefined && !sameHome(servedNow, home) && !replace && !staleAppHelper && !oldKitHelper) {
    io.err('The background helper is already set up for another Talos home, so the app did not change it.')
    io.err(
      `talos-app supervise launchd: the background helper serves ${servedNow}; turn it off there first (talos-app supervise launchd off), or pass --replace to move it to ${home}.`,
    )
    return 1
  }
  if (app && !isMacAppHome(home, userHome, 'darwin')) {
    const appHome = macAppHome(userHome)
    io.err('The background helper was not set up: this Talos home is not the one the app uses.')
    io.err(
      `talos-app supervise launchd: --app installs for the Mac app's own home, ${appHome} (TALOS_APP_HOME in desktop.json, else ~/.config/talos/app), but this Talos home is ${home}. The helper must serve the app's home, or it would run Main beside the app's own pane. Set TALOS_APP_HOME in desktop.json, or run install without --app for ${home}.`,
    )
    return 1
  }

  const notLoaded = `The LaunchAgent is NOT loaded. Load it with: launchctl bootstrap ${target} ${path}`

  // the stand-in goes only when it serves this very home
  const standInHome = plistHome(readOr(standInPath))
  if (standInHome !== undefined && sameHome(standInHome, home)) {
    // what the plist cannot say would be lost silently when the stand-in goes (its tmux socket, for one): the owner moves it by hand
    const extra = plistEnvKeys(readOr(standInPath)).filter((k) => k !== 'TALOS_APP_HOME' && k !== 'PATH')
    if (extra.length > 0) {
      io.err(
        `talos-app supervise launchd: ${STAND_IN_LABEL} also sets ${extra.join(', ')}, which the new LaunchAgent cannot carry over; nothing was changed and it keeps running. Move it by hand: take it off (launchctl bootout) once you no longer need that setting, then run this again.`,
      )
      return 1
    }
    if (await loaded(standIn)) {
      const r = await ctl(['bootout', standIn])
      if (r.code !== 0) {
        io.err(`talos-app supervise launchd: ${fail('bootout', r.code)} for ${STAND_IN_LABEL}; nothing was changed.`)
        return 1
      }
      if (!(await waitFree(standIn))) {
        io.err(
          `talos-app supervise launchd: ${STAND_IN_LABEL} was still shutting down after ${GONE_WAIT_MS / 1000} seconds. Run this again.`,
        )
        return 1
      }
    }
    rmSync(standInPath, { force: true })
    io.out(`Replaced ${STAND_IN_LABEL}: it served this same home.`)
  } else if (standInHome !== undefined) {
    io.out(`Left ${STAND_IN_LABEL} alone: it serves another home (${standInHome}).`)
  }

  const isLoaded = await loaded(svc)
  const foreignFrom = isLoaded ? await loadedElsewhere() : undefined
  if (foreignFrom !== undefined && !isOwners) {
    refuseForeign(foreignFrom, 'this install would replace the helper that is not this home’s;')
    return 1
  }
  // a helper that differs only in how macOS names it (the key, the app's own bun) is left as it is: a new plist would restart it, and cut off
  // what it is doing
  if (isLoaded && foreignFrom === undefined) {
    const others = ownBun === undefined ? [text] : [text, unit(bunToRecord(deps, userHome, io))]
    if (others.some((t) => oldPlist === t || oldPlist === t.replace(APP_BUNDLE_KEY, ''))) text = oldPlist
  }
  const same = readOr(path) === text
  mkdirSync(unitDir, { recursive: true })
  mkdirSync(logs, { recursive: true })
  // a job loaded from another file is replaced even when this plist is unchanged: kicking it would run the wrong home
  if (isLoaded && same && foreignFrom === undefined) {
    chmodSync(path, 0o644)
    // loaded with no process while nobody owns the lock: it exited 0 earlier (a second owner, unreadable settings) and KeepAlive will not
    // start it again, so start it now
    if ((await pidOf(svc)) === null && !lockHeld(home)) {
      const k = await ctl(['kickstart', svc])
      if (k.code !== 0) {
        io.err(`talos-app supervise launchd: ${fail('kickstart', k.code)}; the helper is loaded but not running.`)
        return 1
      }
      // #1277: launchctl exits 0 once launchd accepted the kickstart, even when the job then dies or never runs. Look for the process
      // (or the lock it takes) and, when neither shows, say so where the owner reads: stderr, and supervisor.log beside Main's lines.
      const until = io.now() + KICKSTART_WAIT_MS
      let started = false
      for (;;) {
        if ((await pidOf(svc)) != null || lockHeld(home)) {
          started = true
          break
        }
        if (io.now() >= until) break
        await io.sleep(500)
      }
      if (!started) {
        const lastExit = /last exit (?:code|status) = (\S+)/.exec((await ctl(['print', svc])).stdout)?.[1] ?? 'unknown'
        const line = `a kickstart was accepted (exit 0) but no supervisor process or lock appeared within ${KICKSTART_WAIT_MS / 1000} s; launchd's last exit status: ${lastExit}`
        try {
          mkdirSync(home, { recursive: true })
          auditTo(join(home, SUPERVISOR_FILES.log))('kickstart_no_start', { why: line })
        } catch {
          // the message below still says it
        }
        io.err(`talos-app supervise launchd: the helper did not start: ${line}. See ${logs}/supervise.err.log`)
        return 1
      }
      io.out(`The background helper was loaded but not running; it is started for ${home}.`)
      return 0
    }
    io.out(`The background helper is already installed for ${home}; nothing changed.`)
    return 0
  }
  if (oldKitHelper && !same) setAsideOldHelper(logs, oldPlist, home)
  if (isLoaded) {
    // a different plist: the old one must go first, or launchd keeps running the old definition
    const r = await ctl(['bootout', svc])
    if (r.code !== 0) {
      if (oldKitHelper) io.err('The old background helper would not stop, so the app did not replace it.')
      io.err(`talos-app supervise launchd: ${fail('bootout', r.code)}; the old definition is still loaded.`)
      return 1
    }
    if (!(await waitFree(svc, servedNow ?? home))) {
      if (oldKitHelper) io.err('The old background helper was still stopping, so the app did not finish replacing it.')
      writeAtomic(path, text, 0o644)
      io.err(
        `talos-app supervise launchd: the old supervisor was still stopping after ${GONE_WAIT_MS / 1000} seconds. ${notLoaded}`,
      )
      return 1
    }
  } else if (lockHeld(home)) {
    io.out(
      `note: a supervisor you started yourself already runs for ${home}. The agent will leave it as the owner and stay idle until the next login or: talos-app supervise launchd install`,
    )
  }
  if (!same) writeAtomic(path, text, 0o644)
  else chmodSync(path, 0o644)
  let r = await ctl(['bootstrap', target, path])
  // bootout is asynchronous: the label can still be tearing down for a moment
  for (let n = 0; r.code !== 0 && n < 3; n++) {
    await io.sleep(500)
    r = await ctl(['bootstrap', target, path])
  }
  if (r.code !== 0) {
    io.err(`talos-app supervise launchd: ${fail('bootstrap', r.code)}. ${notLoaded} See ${logs}/supervise.err.log`)
    return 1
  }
  if (oldKitHelper) io.out(OLD_HELPER_REPLACED_LINE)
  io.out(`The background helper is installed for ${home} and runs at login. Logs: ${logs}/supervise.err.log`)
  return 0
}
