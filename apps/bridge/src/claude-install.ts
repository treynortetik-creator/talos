// `talos-app claude install`: install Claude Code as one owner action, with no terminal shown. The Mac app button, the Windows
// tray button and the Linux setup all call it, then read run/claude-install.json (or `talos-app ready --json`, `claude.install`).
//
// What it guarantees:
// - Whoever runs it (the app for the owner, or the owner's agent), it does the same: the installer is fixed, so nothing a caller says
//   changes what runs. No phone or relay route reaches it: the phone only shows the status.
// - The installer is one fixed script with a fixed address and no interpolation, run by argv, never a shell string built from input.
// - It has a limit of about ten minutes; at the limit (or on SIGTERM, SIGINT, SIGHUP) the whole process group is stopped.
// - The installer's output goes to a 0600 log only. The status holds a phase and a reason CODE, never output or a sentence.
// - One install at a time: an exclusive lock file with a takeover when its holder is gone.
// - "Done" is what readiness says (found, version known, not too old): the final check is `readReadiness` itself.
import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, constants, fchmodSync, openSync, statSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type ClaudeFacts,
  claudeInstallStatusFile,
  type InstallPhase,
  type InstallStatus,
  lockFile,
  lockHeld,
  lockWords,
  type ReasonCode,
  readInstallStatus,
  readRegular,
  reasonSentence,
  type StoredStatus,
} from './claude-install-status.ts'
import type { CliIO } from './cli-main.ts'
import type { BridgeEnv } from './config.ts'
import { ensureDir, mtimeMs, removeFile, writeFileAtomic } from './fsutil.ts'
import { withMacProxy } from './mac-network.ts'
import { readReadiness } from './readiness.ts'
import type { ProbeQuery } from './readiness-account.ts'

export { type ClaudeFacts, claudeInstallStatusFile, type InstallPhase, type InstallStatus, readInstallStatus }

export type RunResult = {
  code: number | null
  timedOut: boolean
  aborted?: boolean
  failedToStart?: boolean
  noCurl?: boolean
}
export type InstallRunner = (o: {
  logPath: string
  timeoutMs: number
  signal?: AbortSignal
  /** Called with the installer's process group once it has started: the lock records it. */
  onGroup?: (pid: number) => void
}) => Promise<RunResult>

/**
 * The fixed installer for macOS, Linux and WSL: absolute paths for bash and curl (a PATH entry cannot stand in for them), and `-q` so
 * curl ignores ~/.curlrc. Windows runs `irm https://claude.ai/install.ps1 | iex` from its own tray. Nothing is interpolated but the
 * curl path, which is fixed in code.
 */
export const installerCommand = (curl = '/usr/bin/curl'): { file: string; args: string[] } => ({
  file: '/bin/bash',
  args: ['-c', `set -o pipefail; ${curl} -q -fsSL --proto '=https' https://claude.ai/install.sh | /bin/bash`],
})
export const INSTALL_TIMEOUT_MS = 10 * 60_000
const logFile = (home: string) => join(home, 'logs', 'claude-install.log')

type Lock = { release: () => void; setGroup: (pid: number) => void }

/** One install at a time. Null when another is going; a lock that is not held any more is taken over, one taker at a time. */
function takeLock(home: string): Lock | null {
  const path = lockFile(home)
  const gate = `${path}.takeover`
  ensureDir(dirname(path))
  const mine = String(process.pid)
  const ours = () => {
    const t = readRegular(path)
    return t !== undefined && lockWords(t).pid === process.pid
  }
  const create = (): boolean => {
    try {
      const fd = openSync(path, 'wx', 0o600)
      writeSync(fd, `${mine}\n`)
      closeSync(fd)
      return ours()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      return false
    }
  }
  const lock: Lock = {
    release: () => (ours() ? removeFile(path) : undefined),
    // the installer's group, so the lock stays held while it lives even if this process is killed
    setGroup: (pid) => (ours() ? writeFileAtomic(path, `${mine} ${pid}\n`, 0o600) : undefined),
  }
  if (create()) return lock
  const judged = readRegular(path)
  if (lockHeld(home)) return null
  let gateFd: number
  try {
    gateFd = openSync(gate, 'wx', 0o600)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    // a taker that died in the gate (or a gate from the future) is cleared for the next try
    const age = Date.now() - mtimeMs(gate)
    if (age > 10_000 || age < -2_000) removeFile(gate)
    return null
  }
  try {
    if (readRegular(path) !== judged) return null // it changed under us: give way
    removeFile(path)
    return create() ? lock : null
  } finally {
    closeSync(gateFd)
    removeFile(gate)
  }
}

export type InstallResult = {
  code: 0 | 1 | 2
  status: InstallStatus
  claude?: { found: boolean; version: string | null }
  alreadyInstalled?: boolean
}

/**
 * Run the install. `run` starts the installer (a fake in every test) and `probe` reads Claude again afterwards (readiness).
 * Exit codes: 0 done or already installed; 1 failed; 2 refused (another install is running).
 * `signal` aborts the install.
 */
export async function installClaude(d: {
  home: string
  run: InstallRunner
  probe: () => Promise<ClaudeFacts>
  now?: () => number
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<InstallResult> {
  const now = d.now ?? Date.now
  const at = () => new Date(now()).toISOString()
  const refused = (code: ReasonCode): InstallResult => ({
    code: 2,
    status: { phase: 'failed', reason: reasonSentence(code), at: at() },
  })
  const lock = takeLock(d.home)
  if (!lock) return refused('running') // the running install's status is left alone
  const write = (phase: InstallPhase, code: ReasonCode | null = null, exit?: number | null): InstallStatus => {
    const stored: StoredStatus = {
      phase,
      code,
      ...(typeof exit === 'number' ? { exit } : {}),
      at: at(),
    }
    writeFileAtomic(claudeInstallStatusFile(d.home), `${JSON.stringify(stored)}\n`, 0o600)
    return { phase, reason: code ? reasonSentence(code, exit) : null, at: stored.at }
  }
  const end = (code: 0 | 1, status: InstallStatus, c?: ClaudeFacts, alreadyInstalled?: boolean): InstallResult => ({
    code,
    status,
    ...(c ? { claude: { found: c.found, version: c.version } } : {}),
    ...(alreadyInstalled ? { alreadyInstalled } : {}),
  })
  const interrupted = () => end(1, write('failed', 'interrupted'))
  try {
    write('checking')
    if (d.signal?.aborted) return interrupted()
    const before = await d.probe()
    if (before.found && before.version !== null && before.tooOld !== true)
      return end(0, write('done', 'already'), before, true)
    if (d.signal?.aborted) return interrupted()
    write('installing')
    const ran = await d.run({
      logPath: logFile(d.home),
      timeoutMs: d.timeoutMs ?? INSTALL_TIMEOUT_MS,
      ...(d.signal ? { signal: d.signal } : {}),
      onGroup: (pid) => lock.setGroup(pid),
    })
    if (ran.aborted || d.signal?.aborted) return interrupted()
    if (ran.timedOut) return end(1, write('failed', 'timeout'))
    if (ran.noCurl) return end(1, write('failed', 'nocurl'))
    if (ran.failedToStart) return end(1, write('failed', 'start'))
    if (ran.code !== 0) return end(1, write('failed', 'exit', ran.code))
    write('verifying')
    const after = await d.probe()
    if (!after.found) return end(1, write('failed', 'missing'), after)
    if (after.version === null) return end(1, write('failed', 'noversion'), after)
    if (after.tooOld === true) return end(1, write('failed', 'old'), after)
    return end(0, write('done'), after)
  } finally {
    lock.release()
  }
}

const isExecutableFile = (p: string): boolean => {
  try {
    return statSync(p).isFile() && (statSync(p).mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** The log is a new file made for this run: an old one (or a link planted in its place) is removed first, and the open refuses a link. */
function openLog(path: string): number {
  ensureDir(dirname(path))
  removeFile(path)
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  fchmodSync(fd, 0o600)
  return fd
}

/**
 * Starts the fixed installer by argv in its own process group, output to a 0600 log file. At the limit, or when `signal` aborts, the
 * group gets TERM, then KILL after `graceMs`, so curl and the installer's own children stop too. `script` is for tests only.
 */
export async function spawnInstaller(o: {
  logPath: string
  timeoutMs: number
  env: NodeJS.ProcessEnv
  /** Tests only: a local script in place of the installer. */
  script?: string
  /** Tests only: where curl is. */
  curl?: string
  graceMs?: number
  signal?: AbortSignal
  onGroup?: (pid: number) => void
}): Promise<RunResult> {
  if (o.signal?.aborted) return { code: null, timedOut: false, aborted: true }
  const cmd = installerCommand(o.curl)
  if (o.script === undefined && !isExecutableFile(o.curl ?? '/usr/bin/curl'))
    return { code: null, timedOut: false, noCurl: true }
  let fd: number
  try {
    fd = openLog(o.logPath)
  } catch {
    return { code: null, timedOut: false, failedToStart: true }
  }
  let child: ChildProcess
  try {
    child = spawn(cmd.file, o.script === undefined ? cmd.args : ['-c', o.script], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: o.env,
    })
  } catch {
    closeSync(fd)
    return { code: null, timedOut: false, failedToStart: true }
  }
  const group = child.pid
  if (group) o.onGroup?.(group)
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      if (group) process.kill(-group, sig)
    } catch {
      // already gone
    }
  }
  let timedOut = false
  let aborted = false
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const stop = () => {
    signalGroup('SIGTERM')
    timers.push(setTimeout(() => signalGroup('SIGKILL'), o.graceMs ?? 5_000))
  }
  timers.push(
    setTimeout(() => {
      timedOut = true
      stop()
    }, o.timeoutMs),
  )
  const onAbort = () => {
    aborted = true
    stop()
  }
  o.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await new Promise<RunResult>((resolve) => {
      child.once('error', () => resolve({ code: null, timedOut: false, failedToStart: true }))
      child.once('exit', (code) => {
        if (timedOut || aborted) signalGroup('SIGKILL') // whatever the installer left running in the group
        resolve({ code, timedOut, ...(aborted ? { aborted } : {}) })
      })
    })
  } finally {
    for (const t of timers) clearTimeout(t)
    o.signal?.removeEventListener('abort', onAbort)
    closeSync(fd)
  }
}

/**
 * The installer with the Mac's proxy, when one is set by hand; if it fails that way, once more without it, in the time that is left
 * (the proxy may want a password, or be out of reach, where a direct connection works). A proxy `raw` names itself always stays.
 */
export async function installEitherWay(
  o: Parameters<InstallRunner>[0],
  raw: NodeJS.ProcessEnv,
  proxied = withMacProxy,
  spawnIt = spawnInstaller,
): Promise<RunResult> {
  const start = performance.now()
  const env = await proxied(raw)
  const first = await spawnIt({ ...o, env: installerEnv(env) })
  const left = o.timeoutMs - (performance.now() - start)
  // no exit code: stopped, out of time or never started; that is no failed download
  if (env === raw || !first.code || o.signal?.aborted || left <= 0) return first
  return spawnIt({ ...o, timeoutMs: left, env: installerEnv(raw) })
}

/**
 * What the installer gets: a small environment (it is a downloaded script). Never the session's or the bridge's own variables, an API
 * key, CLAUDECODE or a token: only the names below.
 */
export function installerEnv(raw: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = [
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'XDG_CONFIG_HOME',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'CURL_CA_BUNDLE',
  ]
  const out: NodeJS.ProcessEnv = { PATH: raw.PATH || '/usr/local/bin:/usr/bin:/bin' }
  for (const k of keep) if (raw[k]) out[k] = raw[k]
  return out
}

const USAGE = 'usage: talos-app claude install [--json]'
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

export async function cmdClaude(
  args: string[],
  io: CliIO,
  env: BridgeEnv,
  raw: NodeJS.ProcessEnv,
  deps: {
    run?: InstallRunner
    /** The account probe's query (a fake in tests); the final check is `readReadiness` itself. */
    query?: ProbeQuery
  } = {},
): Promise<number> {
  if (args[0] !== 'install') {
    io.err(USAGE)
    return 2
  }
  let json = false
  try {
    json = Boolean(parseArgs({ args: args.slice(1), options: { json: { type: 'boolean' } }, strict: true }).values.json)
  } catch {
    io.err(USAGE)
    return 2
  }
  // SIGTERM, SIGINT and SIGHUP stop the installer's group and leave a "failed" status, then the command ends normally
  const abort = new AbortController()
  const onSignal = () => abort.abort()
  for (const s of SIGNALS) process.on(s, onSignal)
  let r: InstallResult
  try {
    r = await installClaude({
      home: env.home,
      signal: abort.signal,
      run: deps.run ?? ((o) => installEitherWay(o, raw)),
      probe: async () => {
        const { claude } = await readReadiness(env, raw, deps.query)
        return { found: claude.found, version: claude.version, tooOld: claude.tooOld }
      },
    })
  } finally {
    for (const s of SIGNALS) process.off(s, onSignal)
  }
  if (json) io.out(JSON.stringify({ ...r.status, ...(r.claude ? { claude: r.claude } : {}) }))
  else if (r.code === 0) io.out(r.alreadyInstalled ? 'Claude is already installed.' : 'Claude is installed.')
  else io.err(r.status.reason ?? 'The Claude install failed.')
  if (r.code === 2 && json) io.err(r.status.reason ?? '')
  return r.code
}
