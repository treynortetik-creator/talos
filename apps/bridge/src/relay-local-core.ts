// The shared part of `talos-app relay-local`: flags, health probes, the env file and its keys. The launchd agent (macOS) is in
// relay-local-launchd.ts.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { CliIO } from './cli-main.ts'
import type { TailscaleRunner } from './peer/tailscale-serve.ts'
import { mayRun } from './test-run.ts'

export const DEFAULT_PORT = 8787
/**
 * The relay must answer /healthz within this long of being started before anything is published. It is polled, so a relay
 * that answers sooner ends the wait at once; a Mac under load can take about 35 s.
 */
export const START_WAIT_MS = 90_000

export type CtlResult = { code: number | null; stdout: string; stderr: string }
/** Runs `launchctl <args>`. Injected in tests; never throws. */
export type LaunchctlRunner = (args: readonly string[]) => Promise<CtlResult>

export type RelayLocalDeps = {
  tailscale: TailscaleRunner
  /** True when the relay answers /healthz on this loopback port. */
  health: (port: number) => Promise<boolean>
  /** True when something listens on this loopback port (tells a dead serve handler from a live one). */
  isLive: (port: number) => Promise<boolean>
  /** The node program the service runs. */
  node: string
  /** The repository's apps/relay folder (dist/index.js is built there) and apps/web/dist. */
  relayDir: string
  webDir: string
  /** Where the service definition lives: ~/Library/LaunchAgents. */
  unitDir: string
  /** Anything but `darwin` is refused: relay-local is macOS only. */
  platform?: string
  launchctl?: LaunchctlRunner
  /** Tests only: stands in for the real launchctl, home guard and all (so the guard is proved without ever running launchctl). */
  realLaunchctl?: LaunchctlRunner
  /** The user's home from the user database (never $HOME); a test names its own. */
  realHome?: string
  /** The user id launchd's `gui/<uid>` domain is named by. */
  uid?: number
  /** ~/Library/Logs/Talos */
  logDir?: string
  /** The user's home: the folders the Talos home must not be inside are named from it. */
  userHome?: string
  /** The major version of the node program, or undefined when it cannot be read. */
  nodeMajor?: (node: string) => number | undefined
}

/** What a service definition is built from. */
export type RelayUnitInput = {
  node: string
  relayDir: string
  webDir: string
  dataDir: string
  envFile: string
  port: number
  /** `<machine>.<tailnet>.ts.net` */
  name: string
  logDir?: string
}

/** What a platform adds: the service text, how it starts and stops, how it reports. */
export type Backend = {
  /** The service file. */
  path: string
  render: (i: RelayUnitInput) => string
  /** A sentence refusing the install before anything is written, or undefined. */
  preflight: () => string | undefined
  /** A sentence refusing any change (install or off) before anything is done, or undefined: the home guard. */
  refused?: () => string | undefined
  /** Writes the service and starts it; a sentence on failure. */
  start: (text: string, o: { port: number; restart: boolean; io: CliIO }) => Promise<string | undefined>
  /** The loopback port the installed service uses. */
  installedPort: () => number | undefined
  status: () => Promise<{ lines: string[]; ok: boolean }>
  /** Stops the service and removes its definition (launchd). Absent: `off` only unpublishes. */
  stop?: (dataDir: string, envFile: string) => Promise<{ lines: string[]; fail?: string }>
  /** What `off` says after unpublishing when it does not stop the service. */
  offTail?: string
  logHint: string
}

export const noControl = (label: string, v: string): string => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`${label} holds a newline or control character`)
  return v
}

export const readOr = (p: string): string => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

export const defaultHealth = async (port: number): Promise<boolean> => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) })
    return r.ok
  } catch {
    return false
  }
}
export const defaultIsLive = async (port: number): Promise<boolean> => {
  try {
    const sock = await Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: { data() {}, open() {}, close() {}, error() {} },
    })
    sock.end()
    return true
  } catch {
    return false
  }
}

/** What `launchctl bootout` answers when the job is already on its way out: it goes, but not yet. */
export const BOOTOUT_UNDER_WAY = 36

/** Runs a control program (launchctl) with a time limit; never throws. */
export async function runCtl(cmd: readonly string[]): Promise<CtlResult> {
  try {
    // a test may look at launchd, and change only a stand-in
    if (cmd[0] === 'launchctl' && cmd[1] !== 'print' && !mayRun(Bun.which('launchctl') ?? '/'))
      throw new Error('the real launchctl, in a test')
    const p = Bun.spawn([...cmd], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', timeout: 30_000 })
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout as ReadableStream).text(),
      new Response(p.stderr as ReadableStream).text(),
      p.exited,
    ])
    return { code, stdout, stderr }
  } catch {
    return { code: null, stdout: '', stderr: '' }
  }
}

/** Waits (bounded by START_WAIT_MS on the injected clock) for /healthz on the loopback port. */
export async function waitHealthy(deps: Pick<RelayLocalDeps, 'health'>, port: number, io: CliIO): Promise<boolean> {
  const until = io.now() + START_WAIT_MS
  let up = await deps.health(port)
  while (!up && io.now() < until) {
    await io.sleep(500)
    up = await deps.health(port)
  }
  return up
}

// ---- keys and the env file ---------------------------------------------------------------------------------------------------

const b64u = (b: Buffer) => b.toString('base64url')

/** A VAPID key pair: the uncompressed public point and the private scalar, base64url (what web-push expects). */
export function newVapidKeys(): { pub: string; priv: string } {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  const pub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x as string, 'base64url'),
    Buffer.from(jwk.y as string, 'base64url'),
  ])
  return { pub: b64u(pub), priv: jwk.d as string }
}

export function parseEnvFile(text: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const line of text.split('\n')) {
    const k = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line.trim()) // as systemd reads it
    if (k?.[1] !== undefined && k[2] !== undefined) m.set(k[1], k[2])
  }
  return m
}

/** What the service definition decides: a relay.env that sets one would override it. */
export const UNIT_OWNED = [
  'NODE_ENV',
  'PORT',
  'RELAY_BIND_HOST',
  'IGNORE_X_REAL_IP',
  'DATA_DIR',
  'TALOS_WEB_DIR',
  'PUBLIC_ORIGIN',
  'RP_ID',
  'VAPID_SUBJECT',
  'TRUST_PROXY_HOPS',
]

const fsyncPath = (p: string) => {
  const fd = openSync(p, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Writes `body` to `path` through a temp file in the same folder (never half a file); `mode` from the first byte. */
export function writeAtomic(path: string, body: string, mode: number): void {
  const tmp = `${path}.tmp`
  rmSync(tmp, { force: true }) // a stale one from an interrupted run
  const fd = openSync(tmp, 'wx', mode) // O_EXCL
  try {
    writeSync(fd, body)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(tmp, mode) // the umask may have narrowed it
  renameSync(tmp, path)
  fsyncPath(dirname(path))
}

/**
 * Writes the env file (mode 600) with keys that are missing; a key already there is never replaced. Throws a sentence when the
 * file sets something the unit decides, or when `dataDir` already holds relay.sqlite but no DATA_KEY is left to open it.
 */
export function ensureEnvFile(path: string, o: { keys?: () => Record<string, string>; dataDir?: string } = {}): void {
  const keys = o.keys ?? defaultKeys
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const have = parseEnvFile(text)
  for (const k of UNIT_OWNED)
    if (have.has(k))
      throw new Error(`${path} sets ${k}, which the service unit decides. Remove that line, then run this again.`)
  if (!have.has('DATA_KEY') && o.dataDir !== undefined && existsSync(join(o.dataDir, 'relay.sqlite')))
    throw new Error(
      `The relay's data already exists (${join(o.dataDir, 'relay.sqlite')}) but ${path} has no DATA_KEY, and a new key could not open it. Put the old DATA_KEY line back in that file (from your backup), or move the data folder away to start fresh.`,
    )
  let add = ''
  let fresh: Record<string, string> | undefined
  for (const k of ['DATA_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) {
    if (have.has(k)) continue
    fresh ??= keys()
    add += `${k}=${fresh[k]}\n`
  }
  if (add === '' && existsSync(path)) {
    if ((statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600)
    return
  }
  writeAtomic(path, text === '' || text.endsWith('\n') ? text + add : `${text}\n${add}`, 0o600)
}

export function defaultKeys(): Record<string, string> {
  const v = newVapidKeys()
  return { DATA_KEY: randomBytes(32).toString('base64'), VAPID_PUBLIC_KEY: v.pub, VAPID_PRIVATE_KEY: v.priv }
}

export function parseFlags(args: string[]): { port: number; name?: string; restart: boolean; bad?: string } {
  let port = DEFAULT_PORT
  let name: string | undefined
  let restart = false
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--port') {
      const n = Number(args[++i])
      if (!Number.isInteger(n) || n < 1024 || n > 65535)
        return { port, restart, bad: '--port needs a number from 1024 to 65535' }
      port = n
    } else if (args[i] === '--name') name = args[++i]
    else if (args[i] === '--restart') restart = true
    else return { port, restart, bad: `unknown option ${args[i]}` }
  }
  return { port, restart, ...(name !== undefined ? { name } : {}) }
}
