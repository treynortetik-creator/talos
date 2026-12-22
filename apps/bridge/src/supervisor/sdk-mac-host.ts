// The Mac host of the SDK runner: the facts the Swift app owns, read from <home>/sdk-host/ (the app is the only writer; the bridge only
// reads, but for its one request file, sdk-thread/host-gate.ts; nothing crosses in argv or env). The adapter that reads them is here,
// so the contract with the app lives in this file and host-gate.ts:
//   login-env.json   the login environment, a JSON object of strings (secrets: never logged or audited)
//   seal-ok          `ok <unix-seconds>`, rewritten at every seal check; older than SEAL_MAX_AGE_S, or ahead by more than
//                    SEAL_MAX_AHEAD_S, is not ok
//   sandbox/<hash>.json, why   the per-folder sandbox block and the app's reason for a refusal (host-gate.ts)
// The Mac host is built for the Mac app’s home (startSupervisorSdk). The sandbox and the seal stay the app's: the bridge builds no rule and checks nothing beyond what the files say.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type SdkHostPort, WorkerState } from '@talos-app/protocol'
import { readOsSandboxSwitch } from '../guards/os-sandbox.ts'
import { realFileSync } from '../real-file.ts'
import { macGate } from '../sdk-thread/host-gate.ts'
import { SLOT_STATES } from '../worker-lifecycle/index.ts'
import { superviseHost } from './host-platform.ts'
import { isMacAppHome } from './main-config.ts'
import { startSdkRunner } from './sdk-wiring.ts'

export { superviseHost } from './host-platform.ts'
export const SDK_HOST_DIR = 'sdk-host'
export const LOGIN_ENV_FILE = 'login-env.json'
export const SEAL_FILE = 'seal-ok'
/** A seal flag older than this is not ok. */
export const SEAL_MAX_AGE_S = 120
/** A seal flag dated further ahead than this is not ok (clock skew between the app and the bridge is a few seconds at most). */
export const SEAL_MAX_AHEAD_S = 5

export const sdkHostDir = (home: string): string => join(home, SDK_HOST_DIR)

export type MacHostDeps = {
  home: string
  /** The claude file, resolved to its real path; null: unknown (the plan's program is then used). */
  claudePath: () => string | null
  /** The launch plan as the host gives it (already gated, host-gate.ts). */
  plan: SdkHostPort['plan']
  post: SdkHostPort['post']
  audit: SdkHostPort['audit']
  /** ms */
  now?: () => number
  readFile?: (p: string) => string | null
  /** Is this a plain file (not a link)? */
  isFile?: (p: string) => boolean
  /** A plain file's permission bits, or null (not a plain file, or not there). */
  modeOf?: (p: string) => number | null
}

const plainRead = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}
const plainIsFile = (p: string): boolean => {
  try {
    return lstatSync(p).isFile()
  } catch {
    return false
  }
}
/** The file's permission bits (a plain file only, never a link), or null. */
const plainModeOf = (p: string): number | null => {
  try {
    const st = lstatSync(p)
    return st.isFile() ? st.mode & 0o777 : null
  } catch {
    return null
  }
}

export function buildMacSdkHost(d: MacHostDeps): SdkHostPort {
  const dir = sdkHostDir(d.home)
  const read = d.readFile ?? plainRead
  const isFile = d.isFile ?? plainIsFile
  const now = d.now ?? Date.now
  const modeOf = d.modeOf ?? plainModeOf
  return {
    claudePath: d.claudePath,
    loginEnv: () => {
      // it holds secrets: only the owner may read it (0600), and it is a plain file; else it is as good as not read
      const mode = modeOf(join(dir, LOGIN_ENV_FILE))
      if (mode === null || (mode & 0o077) !== 0) {
        if (mode !== null) d.audit('sdk_host_login_env_mode', { mode: mode.toString(8) })
        return null
      }
      const text = read(join(dir, LOGIN_ENV_FILE))
      if (text === null) return null
      try {
        const o: unknown = JSON.parse(text)
        if (!o || typeof o !== 'object' || Array.isArray(o)) return null
        const entries = Object.entries(o)
        if (!entries.every(([, v]) => typeof v === 'string')) return null
        return Object.fromEntries(entries) as Record<string, string>
      } catch {
        return null
      }
    },
    // no single profile: it is per folder (host-gate.ts), so the contract's one path stays unset
    homePaths: { home: d.home, threadsDir: join(d.home, 'threads'), workersFile: join(d.home, 'sdk-workers.json') },
    sealOk: () => {
      const f = join(dir, SEAL_FILE)
      if (!isFile(f)) return false
      const m = /^ok (\d{1,12})\n?$/.exec(read(f) ?? '')
      if (!m) return false
      const age = now() / 1000 - Number(m[1])
      return age <= SEAL_MAX_AGE_S && age >= -SEAL_MAX_AHEAD_S
    },
    plan: d.plan,
    post: d.post,
    audit: d.audit,
  }
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** A missing or empty workers.json means no panes. An unreadable registry may still own panes. */
function appWorkers(home: string): { threads: Record<string, unknown>; aside: Record<string, unknown> } | null {
  let text: string
  try {
    text = readFileSync(join(home, 'workers.json'), 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { threads: {}, aside: {} } : null
  }
  if (!text.trim()) return { threads: {}, aside: {} }
  try {
    const raw: unknown = JSON.parse(text)
    if (!isMap(raw) || !isMap(raw.threads)) return null
    const aside = raw.unreadable_threads
    return aside === undefined || isMap(aside) ? { threads: raw.threads, aside: aside ?? {} } : null
  } catch {
    return null
  }
}

/** A listed thread, even a resting one, is the app's until it has handed the session over. */
export function appHoldsThread(home: string, thread: string): boolean {
  const workers = appWorkers(home)
  return !workers || Object.hasOwn(workers.threads, thread) || Object.hasOwn(workers.aside, thread)
}

function appLiveCount(home: string): number {
  const workers = appWorkers(home)
  if (!workers) return Infinity
  const occupied = new Set(Object.keys(workers.aside))
  for (const [id, entry] of Object.entries(workers.threads)) {
    const state = WorkerState.safeParse(isMap(entry) ? entry.state : undefined)
    if (!state.success || SLOT_STATES.includes(state.data)) occupied.add(id)
  }
  return occupied.size
}

export type SupervisorSdkPieces = Omit<Parameters<typeof startSdkRunner>[0], 'host'> & {
  /** The claude file for a login environment (the supervisor's own lookup), or null. */
  resolveClaude: (env: Record<string, string>) => string | null
  now?: () => number
}

/**
 * The runner on the Mac: the supervisor's own pieces (startSdkRunner) plus the Mac host's facts and gate. Built for the app’s home, whether
 * or not the app has made its folder yet: without it the seal is not ok and every start is held (never the generic host's `true`).
 */
export function startMacSdkHost(d: SupervisorSdkPieces) {
  const gate = macGate({
    home: d.home,
    osSandboxOn: () => readOsSandboxSwitch(d.home),
    sealOk: () => facts.sealOk(),
    loginEnv: () => facts.loginEnv(),
  })
  const facts = buildMacSdkHost({
    home: d.home,
    claudePath: () => {
      const env = facts.loginEnv()
      const found = env ? d.resolveClaude(env) : null
      try {
        return found ? realFileSync(found) : null
      } catch {
        return null
      }
    },
    plan: gate.plan((o) => d.port().launch.plan(o)),
    post: (thread, text, quiet) => d.port().post?.(thread, text, quiet) ?? Promise.resolve('unknown'),
    audit: d.audit,
    ...(d.now ? { now: d.now } : {}),
  })
  // the panes on a Mac are the app's, not this process's lifecycle (which refuses every thread there): its workers.json says who holds one
  const lifecycle: SupervisorSdkPieces['lifecycle'] = () => ({
    holds: (id) => appHoldsThread(d.home, id) || (d.lifecycle()?.holds(id) ?? false),
    liveCount: () => appLiveCount(d.home) + (d.lifecycle()?.liveCount() ?? 0),
  })
  return startSdkRunner({
    ...d,
    lifecycle,
    host: { facts, gate, realFile: (p) => facts.claudePath() ?? realFileSync(p) },
  })
}

/** What the supervisor starts for its SDK threads: the Mac host for the app’s home, the generic runner elsewhere. */
export function startSupervisorSdk(d: SupervisorSdkPieces, userHome: string) {
  return isMacAppHome(d.home, userHome) ? startMacSdkHost(d) : startSdkRunner(d)
}
