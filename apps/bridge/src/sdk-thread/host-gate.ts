// What the Mac host requires before an SDK session starts in a folder. The Swift app owns the sandbox and the seal; the bridge only
// reads what the app wrote and refuses to go on without it (fail closed, never "no file, so no sandbox"):
//   <home>/sdk-host/sandbox/<16 hex of sha256(folder real path)>.json   {"folder": "<real path>", "sandbox": {...}, "env": {...}}
// The bridge builds no sandbox rule. The app's block goes into the session's own settings file (workers/<thread>/settings.json) as its
// `sandbox` key, and the app's `env` into its `env` key, written whole and atomically (the pinned SDK refuses a settings FILE PATH
// together with an `sandbox` option, so the option is never used). Both are written when the plan is made and again when the session's
// query starts, from a fresh read. A profile that is not there yet, is unparseable, names another folder or carries an env the
// allowlist does not take is asked for again (sdk-host-requests/<hash>.json) and the start waits; a profile whose `enabled` disagrees
// with config.json's os_sandbox fails the start. Nothing is ever let through on a guess.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { realFileSync } from '../real-file.ts'
import { folderGoneText } from './folder-gone.ts'
import type { SdkQueryFn, SdkThreadPort } from './port.ts'

export type FolderSandbox =
  | { state: 'ok'; sandbox: Record<string, unknown>; env: Record<string, string>; real: string }
  | { state: 'wait'; reason: string }
  | { state: 'refused'; reason: string }

export type MacGateDeps = {
  home: string
  /** Is the host's seal intact now (sdk-mac-host.ts sealOk)? Not intact: every start is held. */
  sealOk: () => boolean
  /** This bridge's own reading of config.json's os_sandbox. */
  osSandboxOn: () => boolean
  /** The login environment (the profile's GIT_CONFIG_COUNT builds on its own count); null until it is read. */
  loginEnv: () => Record<string, string> | null
  resolveDir?: (p: string) => string
  readFile?: (p: string) => string | null
  /** Asks the app for a folder's profile (default: writeSandboxRequest). */
  request?: (home: string, hash: string, folder: string) => void
  /** Writes a file whole, atomically (default: temp file and rename). */
  writeFile?: (file: string, text: string) => void
}

const plainRead = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** The folder's name as the app hashes it: its real path, UTF-8, no trailing slash. */
const bare = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p)
export const folderHash = (realFolder: string): string =>
  createHash('sha256').update(bare(realFolder), 'utf8').digest('hex').slice(0, 16)
export const profileFile = (home: string, hash: string): string => join(home, 'sdk-host', 'sandbox', `${hash}.json`)
/** The session's settings file, where the planner writes it. */
export const settingsFileFor = (home: string, thread: string): string => join(home, 'workers', thread, 'settings.json')
/** How soon a start that waits for the app's profile asks again (the app builds it within about 10 s). */
export const GATE_RETRY_MS = 2_000
export const SEAL_HELD = 'the host seal is not intact'
/**
 * The hold's text when the seal flag is only stale or missing and the app left no reason: the app is closed, nothing is broken. It must
 * not start with SEAL_HELD: the Mac app reads that prefix (with a why/_seal) as a broken seal (SdkMainHold, SdkMainStop.swift).
 */
export const APP_AWAY = 'waiting for the Talos app to open'
export const WAITING = 'waiting for the Mac app to prepare this folder’s sandbox'

/**
 * The one place the bridge writes toward the app: a request for a folder's profile, `<home>/sdk-host-requests/<hash>.json` with
 * {"folder"} (a sibling of sdk-host/, which the app alone writes), written as a dot-named temp file and renamed into place. The app
 * builds the profile and deletes the request. A request that is already there is left alone. Never throws: a failure to ask only
 * means the start keeps waiting.
 */
export function writeSandboxRequest(home: string, hash: string, folder: string): void {
  try {
    const file = join(home, 'sdk-host-requests', `${hash}.json`)
    if (!existsSync(file)) writeFileAtomic(file, `${JSON.stringify({ folder })}\n`, 0o600)
  } catch {
    // the folder cannot be made: the start keeps waiting
  }
}

// ---- the profile's env: an allowlist, nothing else passes ------------------------------------------------------------------------

/** The cache variables the app sets for a sandboxed run, each to exactly `<folder>/.cache/<dir>`. */
export const CACHE_ENV: Readonly<Record<string, string>> = {
  npm_config_cache: 'npm',
  npm_config_store_dir: 'pnpm-store',
  BUN_INSTALL_CACHE_DIR: 'bun',
  XDG_CACHE_HOME: 'xdg',
  XDG_STATE_HOME: 'state',
  PNPM_HOME: 'pnpm',
  npm_config_devdir: 'node-gyp',
  PLAYWRIGHT_BROWSERS_PATH: 'playwright',
}
/** Never accepted, whatever their value (the allowlist would not take them either: this says why). */
const NEVER_ENV = /^(PATH|NODE_OPTIONS|LD_.*|DYLD_.*|ANTHROPIC_.*|CLAUDE_.*)$/

/** The profile's env checked against the allowlist: the map to merge, or the reason the start waits. */
export function checkProfileEnv(
  env: unknown,
  real: string,
  home: string,
  login: Record<string, string> | null,
  resolveDir: (p: string) => string,
): { env: Record<string, string> } | { reason: string } {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return { reason: 'its environment is missing' }
  const e = env as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(e)) {
    if (typeof v !== 'string') return { reason: `its environment value ${k} is not text` }
    if (NEVER_ENV.test(k)) return { reason: `its environment sets ${k}, which is never taken` }
    const dir = CACHE_ENV[k]
    if (dir !== undefined) {
      if (v !== `${real}/.cache/${dir}`) return { reason: `its environment value ${k} is not ${real}/.cache/${dir}` }
    } else if (!/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k))
      return { reason: `its environment sets ${k}, which is not on the list` }
    out[k] = v
  }
  const gitKeys = Object.keys(out).filter((k) => k.startsWith('GIT_CONFIG_'))
  if (gitKeys.length > 0) {
    if (!login) return { reason: 'the login environment is not read yet' }
    const n = Number(login.GIT_CONFIG_COUNT ?? '0')
    if (!Number.isInteger(n) || n < 0) return { reason: 'the login environment’s GIT_CONFIG_COUNT is not a count' }
    const value = out[`GIT_CONFIG_VALUE_${n}`]
    const homes = new Set([bare(home), bare(resolveDirOr(resolveDir, home))])
    const ok =
      out.GIT_CONFIG_COUNT === String(n + 1) &&
      out[`GIT_CONFIG_KEY_${n}`] === 'core.excludesFile' &&
      value !== undefined &&
      value.startsWith('/') &&
      !value.split('/').includes('..') &&
      [...homes].some((h) => dirname(value) === join(h, 'sandbox')) &&
      gitKeys.length === 3
    if (!ok)
      return { reason: `its git settings are not one core.excludesFile entry at index ${n} under ${home}/sandbox` }
  }
  return { env: out }
}
const resolveDirOr = (resolveDir: (p: string) => string, p: string): string => {
  try {
    return resolveDir(p)
  } catch {
    return p
  }
}

// ---- reading the profile ----------------------------------------------------------------------------------------------------------

export function folderSandbox(d: MacGateDeps, cwd: string): FolderSandbox {
  const read = d.readFile ?? plainRead
  const resolveDir = d.resolveDir ?? realFileSync
  let real: string
  try {
    real = bare(resolveDir(cwd))
  } catch {
    return { state: 'refused', reason: folderGoneText(cwd) }
  }
  const hash = folderHash(real)
  const ask = () => (d.request ?? writeSandboxRequest)(d.home, hash, real)
  const wait = (detail?: string): FolderSandbox => {
    ask()
    const why = whyOf(d, hash)
    return {
      state: 'wait',
      reason: `${WAITING}${detail ? ` (${detail})` : ''}${why ? ` (the app says: ${why})` : ''}`,
    }
  }
  const text = read(profileFile(d.home, hash))
  if (text === null) return wait()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  const o = parsed as { folder?: unknown; sandbox?: unknown; env?: unknown } | null
  const block = o?.sandbox as Record<string, unknown> | undefined
  if (
    !o ||
    typeof o !== 'object' ||
    typeof o.folder !== 'string' ||
    !block ||
    typeof block !== 'object' ||
    Array.isArray(block)
  )
    return wait('its sandbox settings for this folder cannot be read')
  if (o.folder !== real) return wait('its sandbox settings are for another folder')
  if (typeof block.enabled !== 'boolean' || block.enabled !== d.osSandboxOn())
    return { state: 'refused', reason: 'the app’s sandbox and config.json’s os_sandbox disagree, so no session starts' }
  const env = checkProfileEnv(o.env, real, d.home, d.loginEnv(), resolveDir)
  if ('reason' in env) return wait(env.reason)
  return { state: 'ok', sandbox: block, env: env.env, real }
}

/** The app's own words for a folder (`why/<hash>`) or for the seal (`why/_seal`): one short line, only text. */
function whyOf(d: MacGateDeps, name: string): string {
  const text = (d.readFile ?? plainRead)(join(d.home, 'sdk-host', 'why', name)) ?? ''
  return text
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, 300)
}

// ---- the settings file ------------------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * The session's settings with the app's block as `sandbox` (replacing whatever was built here; the `network` object it had is kept, as
 * the CLI path keeps it) and the app's env over `env`. Written whole and atomically; the new text, or why it could not be.
 */
export function applyProfile(
  d: MacGateDeps,
  file: string,
  r: Extract<FolderSandbox, { state: 'ok' }>,
): { text: string } | { reason: string } {
  const old = (d.readFile ?? plainRead)(file)
  let settings: unknown
  try {
    settings = old === null ? null : JSON.parse(old)
  } catch {
    settings = null
  }
  if (!isObj(settings)) return { reason: 'the session’s settings file cannot be read, so no session starts' }
  const net = isObj(settings.sandbox) ? settings.sandbox.network : undefined
  const next = {
    ...settings,
    sandbox: { ...r.sandbox, ...(isObj(net) ? { network: net } : {}) },
    env: { ...(isObj(settings.env) ? settings.env : {}), ...r.env },
  }
  const text = JSON.stringify(next)
  try {
    ;(d.writeFile ?? ((f, t) => writeFileAtomic(f, t, 0o600)))(file, text)
  } catch {
    return { reason: 'the session’s settings file cannot be written, so no session starts' }
  }
  return { text }
}

export function macGate(d: MacGateDeps) {
  const sealWhy = () => {
    const why = whyOf(d, '_seal')
    return why ? `${SEAL_HELD} (the app says: ${why})` : APP_AWAY
  }
  return {
    /** The seal hold's text: the app's own reason (why/_seal) when it left one, else that the app is away (stale or missing flag). */
    sealWhy,
    /** Holds a start while this folder's profile is being made (asked only while the seal is intact). */
    startGate: (t: WorkerThread): { why: string; retryMs?: number } | null => {
      if (d.loginEnv() === null) return null // the runner's own hold says that one
      const r = folderSandbox(d, t.cwd)
      return r.state === 'wait' ? { why: r.reason, retryMs: GATE_RETRY_MS } : null
    },
    /** The plan, with the app's block and env written into the settings file it names. */
    plan:
      (plan: SdkThreadPort['plan']): SdkThreadPort['plan'] =>
      (o) => {
        if (!d.sealOk()) return { refused: { code: 'start_failed', detail: sealWhy() } }
        const r = folderSandbox(d, o.thread.cwd)
        if (r.state !== 'ok') return { refused: { code: 'start_failed', detail: r.reason } }
        // the one place a plan is marked as the Mac host's: the seal holds and the app's profile for this folder is in force (worker-policy.ts)
        const p = plan(o.sdk ? { ...o, macHost: true } : o)
        if ('refused' in p) return p
        const argv = p.launch.argv
        const at = argv.indexOf('--settings')
        if (at < 0 || argv[at + 1] !== settingsFileFor(d.home, o.thread.id))
          return {
            refused: {
              code: 'start_failed',
              detail: 'the session’s settings are not the planner’s own file, so no session starts',
            },
          }
        const w = applyProfile(d, settingsFileFor(d.home, o.thread.id), r)
        return 'reason' in w ? { refused: { code: 'start_failed', detail: w.reason } } : { ...p, settingsJSON: w.text }
      },
    /** The query the session is started with: the profile read again, written into the settings file again, and the session runs in the folder's real path. */
    query:
      (query: SdkQueryFn): SdkQueryFn =>
      (a) => {
        if (!d.sealOk()) throw new Error(sealWhy())
        const r = folderSandbox(d, a.options.cwd ?? '')
        if (r.state !== 'ok') throw new Error(r.reason)
        const file = typeof a.options.settings === 'string' ? a.options.settings : ''
        const m = /^(.*)\/workers\/([^/]+)\/settings\.json$/.exec(file)
        if (!m || file !== settingsFileFor(d.home, m[2] as string))
          throw new Error('the session’s settings are not the planner’s own file, so no session starts')
        const w = applyProfile(d, file, r)
        if ('reason' in w) throw new Error(w.reason)
        return query({ ...a, options: { ...a.options, cwd: r.real } })
      },
  }
}
export type MacGate = ReturnType<typeof macGate>
