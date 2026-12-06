// Ported from T3 Code (MIT) packages/tailscale/src/tailscale.ts @ a22a4f9bba
// Plain TypeScript for Bun (Bun.spawn), not Effect. What it keeps from T3: reading the status (state, MagicDNS name, tailnet
// addresses, the `https` capability), the `serve` arguments, a serve-off that removes only our own handler, a table of named
// failures so raw stderr is never shown (it can hold `tskey-` keys), and the check of the HTTPS capability BEFORE calling serve
// (without it `tailscale serve` prints a notice and exits 0 having done nothing).
import { isTailnetName } from '@talos-app/protocol'
import { TAILSCALE_BINARIES } from './tailnet.ts'

export const DEFAULT_SERVE_PORT = 443
const STATUS_TIMEOUT_MS = 3500
const SERVE_TIMEOUT_MS = 10_000

export type TailscaleStatus = {
  /** The backend's own word (Running, Stopped, NeedsLogin, ...). */
  backendState: string | undefined
  /** `<machine>.<tailnet>.ts.net`, no trailing dot; undefined when not a MagicDNS name. */
  dnsName: string | undefined
  tailnetIpv4: string[]
  /** Whether this node may use HTTPS certificates (`https` in its capability map). null: the status does not say. */
  httpsEnabled: boolean | null
}

const isTailnetIpv4 = (a: string): boolean => {
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a)
  return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127
}

/** Never throws; undefined when the text is not a status. */
export function parseTailscaleStatus(json: string): TailscaleStatus | undefined {
  let j: unknown
  try {
    j = JSON.parse(json)
  } catch {
    return undefined
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return undefined
  const o = j as {
    BackendState?: unknown
    Self?: { DNSName?: unknown; TailscaleIPs?: unknown; CapMap?: unknown } | null
  }
  const self = typeof o.Self === 'object' && o.Self !== null ? o.Self : undefined
  const dns = typeof self?.DNSName === 'string' ? self.DNSName.trim().toLowerCase().replace(/\.+$/, '') : ''
  const ips = Array.isArray(self?.TailscaleIPs) ? (self.TailscaleIPs as unknown[]) : []
  const cap = self?.CapMap
  return {
    backendState: typeof o.BackendState === 'string' ? o.BackendState : undefined,
    dnsName: isTailnetName(dns) ? dns : undefined,
    tailnetIpv4: ips.filter((a): a is string => typeof a === 'string' && isTailnetIpv4(a)),
    httpsEnabled:
      typeof cap === 'object' && cap !== null && !Array.isArray(cap) ? Object.hasOwn(cap as object, 'https') : null,
  }
}

/** `tailscale serve --bg --https=443 http://127.0.0.1:<port>`: the web handler at the root of the HTTPS port. */
export const serveArgs = (port: number, servePort: number = DEFAULT_SERVE_PORT): string[] => [
  'serve',
  '--bg',
  `--https=${servePort}`,
  `http://127.0.0.1:${port}`,
]

/** Removes only the root handler on our HTTPS port. Naming the path matters: without it the CLI removes every handler there. */
export const serveOffArgs = (servePort: number = DEFAULT_SERVE_PORT): string[] => [
  'serve',
  `--https=${servePort}`,
  '--set-path=/',
  'off',
]

// ---- named failures ------------------------------------------------------------------------------------------------------

export type Diagnostic =
  | 'no-existing-handler'
  | 'not-logged-in'
  | 'not-running'
  | 'permission-denied'
  | 'unsupported-target'
  | 'unknown'

const PATTERNS: ReadonlyArray<readonly [RegExp, Exclude<Diagnostic, 'unknown'>]> = [
  [/handler does not exist/i, 'no-existing-handler'],
  [/not logged in|logged out|needs? login/i, 'not-logged-in'],
  [
    /doesn't appear to be running|tailscaled\.service not running|tailscale is stopped|failed to connect to local tailscale[\s\S]*(connection refused|no such file or directory)/i,
    'not-running',
  ],
  [/permission denied|access denied|must be root|operation not permitted/i, 'permission-denied'],
  [/doesn't support connecting to remote destinations/i, 'unsupported-target'],
]

/** Names a failure from its stderr. The text itself is never kept or shown. */
export function diagnose(stderr: string): Diagnostic {
  return PATTERNS.find(([re]) => re.test(stderr))?.[1] ?? 'unknown'
}

export const SENTENCES = {
  missing:
    'Tailscale is not installed on this machine (no tailscale program was found). Install it, then run sudo tailscale up.',
  'not-running':
    'Tailscale is not running on this machine. Start it (sudo systemctl enable --now tailscaled), then run sudo tailscale up.',
  'not-logged-in': 'Tailscale is not signed in on this machine. Run sudo tailscale up, sign in, then run this again.',
  'needs-approval':
    'Tailscale is waiting for an admin of your tailnet to approve this machine. Approve it, then run this again.',
  'https-off':
    'HTTPS certificates are off for your tailnet. Turn them on at https://login.tailscale.com/admin/dns, then run this again.',
  'permission-denied':
    'Tailscale will not let this user change its settings. Run sudo tailscale set --operator=$USER once, then run this again.',
  'unsupported-target': 'Tailscale here cannot publish a local port. Update Tailscale, then run this again.',
  timeout: 'Tailscale did not answer in time. Check that it is running (tailscale status), then run this again.',
  'no-existing-handler': 'Tailscale has no handler of ours to remove: nothing is published on this port.',
  'https-unknown':
    'Tailscale did not say whether HTTPS certificates are on for this machine. Turn them on at https://login.tailscale.com/admin/dns, make sure Tailscale is up to date, then run this again.',
  'public-relay': 'The relay is PUBLIC via Funnel on :443. Run tailscale funnel 443 off.',
  'public-funnel':
    'Tailscale Funnel is enabled on port 443. Run tailscale funnel 443 off before publishing the local relay.',
  'serve-busy':
    "Something else is already published at the root of this machine's HTTPS port 443 by tailscale serve. It is left alone. Run tailscale serve status to see it, remove it yourself if you do not need it, then run this again.",
  'serve-unreadable':
    "Tailscale's serve settings could not be read, so nothing was published. Run tailscale serve status to see why, then run this again.",
  'serve-nothing':
    'tailscale serve said it worked, but the relay is not published (tailscale serve status does not show it). Check tailscale serve status and the HTTPS certificate setting at https://login.tailscale.com/admin/dns.',
  'no-name': 'Tailscale did not report a name for this machine under your tailnet (<machine>.<tailnet>.ts.net).',
  unknown:
    'Tailscale could not publish the relay. Its message is not shown here (it can hold a key); run tailscale serve status to see what is set.',
} as const

// ---- running it ------------------------------------------------------------------------------------------------------------

export type TsResult = { code: number | null; stdout: string; stderr: string; missing?: boolean; timedOut?: boolean }
/** Runs `tailscale <args>`. Injected in tests; never throws. */
export type TailscaleRunner = (args: readonly string[], timeoutMs: number) => Promise<TsResult>

/** The real runner: the first Tailscale program that starts (PATH first, then the usual install places). */
export const runTailscale: TailscaleRunner = async (args, timeoutMs) => {
  for (const bin of TAILSCALE_BINARIES) {
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn([bin, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      })
    } catch {
      continue // this program is not there
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ])
    return { code, stdout, stderr, ...(proc.signalCode !== null ? { timedOut: true } : {}) }
  }
  return { code: null, stdout: '', stderr: '', missing: true }
}

export type Refusal = { ok: false; why: string; kind: keyof typeof SENTENCES }
export type Ready = { ok: true; name: string; status: TailscaleStatus }
const refuse = (kind: keyof typeof SENTENCES): Refusal => ({ ok: false, why: SENTENCES[kind], kind })

/** Reads the status and refuses, in one sentence, when serve could not work: not installed, stopped, signed out, HTTPS off. */
export async function checkServeReady(run: TailscaleRunner): Promise<Ready | Refusal> {
  const r = await run(['status', '--json'], STATUS_TIMEOUT_MS)
  if (r.missing) return refuse('missing')
  if (r.timedOut) return refuse('timeout')
  const status = parseTailscaleStatus(r.stdout)
  if (status === undefined) {
    // exit non-zero with no status: the failure's own kind, else "not running" (the daemon did not answer)
    const d = r.code === 0 ? 'unknown' : diagnose(r.stderr)
    return refuse(d === 'unknown' ? 'not-running' : d)
  }
  if (status.backendState === 'NeedsLogin') return refuse('not-logged-in')
  if (status.backendState === 'NeedsMachineAuth') return refuse('needs-approval')
  if (status.backendState !== 'Running') return refuse('not-running')
  // checked BEFORE serve, which would exit 0 having done nothing; a status that does not say is not a yes
  if (status.httpsEnabled === false) return refuse('https-off')
  if (status.httpsEnabled === null) return refuse('https-unknown')
  if (status.dnsName === undefined) return refuse('no-name')
  return { ok: true, name: status.dnsName, status }
}

/** Calls serve (after the checks above). Only the diagnostics table's sentences ever come back; stderr never does. */
export async function runServe(run: TailscaleRunner, port: number): Promise<{ ok: true } | Refusal> {
  const r = await run(serveArgs(port), SERVE_TIMEOUT_MS)
  if (r.missing) return refuse('missing')
  if (r.timedOut) return refuse('timeout')
  if (r.code === 0) return { ok: true }
  return refuse(diagnose(r.stderr))
}

/** Removes only our handler. */
export async function runServeOff(run: TailscaleRunner): Promise<{ ok: true } | Refusal> {
  const r = await run(serveOffArgs(), SERVE_TIMEOUT_MS)
  if (r.missing) return refuse('missing')
  if (r.timedOut) return refuse('timeout')
  return r.code === 0 ? { ok: true } : refuse(diagnose(r.stderr))
}

type WebSite = { Handlers?: Record<string, { Proxy?: unknown }> }
type ServeConfig = {
  AllowFunnel?: Record<string, boolean>
  TCP?: Record<string, { TCPForward?: unknown }>
  Web?: Record<string, WebSite>
}
const readConfig = (json: string): ServeConfig | undefined => {
  try {
    const j: unknown = JSON.parse(json)
    if (j === null) return {} // tailscaled has no Serve configuration yet
    return typeof j === 'object' && !Array.isArray(j) ? (j as ServeConfig) : undefined
  } catch {
    return undefined
  }
}
const publicFunnel = (cfg: ServeConfig, port: number) =>
  Object.entries(cfg.AllowFunnel ?? {}).some(([hostPort, enabled]) => enabled && hostPort.endsWith(`:${port}`))

export function relayIsPublic(json: string, port: number, name: string): boolean {
  const cfg = readConfig(json)
  return cfg?.AllowFunnel?.[`${name}:${DEFAULT_SERVE_PORT}`] === true && serveShowsPort(json, port, name)
}

const loopbackTarget = (proxy: unknown): number | undefined => {
  if (typeof proxy !== 'string') return undefined
  const m = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)\/?$/i.exec(proxy)
  return m ? Number(m[2]) : undefined
}

/** Who holds the root of the HTTPS port: nobody, our port, only a dead loopback port (an unclean exit leaves one), or another live thing. */
export type RootHolder = 'none' | 'ours' | 'dead' | 'other' | 'unreadable' | 'public-funnel' | 'public-relay'

export async function readRootHolder(
  run: TailscaleRunner,
  port: number,
  isLive: (port: number) => Promise<boolean>,
  servePort: number = DEFAULT_SERVE_PORT,
  purpose: 'publish' | 'remove' = 'publish',
  name?: string,
): Promise<RootHolder> {
  const r = await run(['serve', 'status', '--json'], STATUS_TIMEOUT_MS)
  if (r.code !== 0) return 'unreadable'
  const cfg = readConfig(r.stdout)
  if (cfg === undefined) return 'unreadable'
  if (purpose === 'publish' && publicFunnel(cfg, servePort)) {
    return name && cfg.AllowFunnel?.[`${name}:${servePort}`] && serveShowsPort(r.stdout, port, name, servePort)
      ? 'public-relay'
      : 'public-funnel'
  }
  const holders: Array<{ loopback?: number }> = []
  if (cfg.TCP?.[String(servePort)]?.TCPForward !== undefined) holders.push({})
  for (const [hostPort, site] of Object.entries(cfg.Web ?? {})) {
    if (Number(hostPort.slice(hostPort.lastIndexOf(':') + 1)) !== servePort) continue
    const root = site?.Handlers?.['/']
    if (root === undefined) continue
    const lb = loopbackTarget(root.Proxy)
    holders.push(lb === undefined ? {} : { loopback: lb })
  }
  if (holders.length === 0) return 'none'
  if (holders.some((h) => h.loopback === port)) return 'ours'
  const live = await Promise.all(holders.map((h) => (h.loopback === undefined ? true : isLive(h.loopback))))
  return live.includes(true) ? 'other' : 'dead'
}

/**
 * Publishes the loopback port: refuses when the root of the HTTPS port is someone else's (or unreadable), and afterwards
 * requires that serve status really shows our port under this machine's name (serve can exit 0 having done nothing).
 */
export async function publishServe(
  run: TailscaleRunner,
  port: number,
  name: string,
  isLive: (port: number) => Promise<boolean>,
): Promise<{ ok: true } | Refusal> {
  const holder = await readRootHolder(run, port, isLive, undefined, 'publish', name)
  if (holder === 'unreadable') return refuse('serve-unreadable')
  if (holder === 'public-funnel' || holder === 'public-relay') return refuse(holder)
  if (holder === 'other') return refuse('serve-busy')
  const served = await runServe(run, port)
  if (!served.ok) return served
  const after = await run(['serve', 'status', '--json'], STATUS_TIMEOUT_MS)
  const cfg = after.code === 0 ? readConfig(after.stdout) : undefined
  const ours = cfg && serveShowsPort(after.stdout, port, name)
  if (cfg && publicFunnel(cfg, DEFAULT_SERVE_PORT)) {
    if (ours) {
      const removed = await runServeOff(run)
      if (!removed.ok) return { ...removed, why: `${SENTENCES['public-funnel']} Removal failed. ${removed.why}` }
    }
    return refuse('public-funnel')
  }
  return ours ? { ok: true } : refuse('serve-nothing')
}

/** True when serve status shows a root handler proxying to our loopback port (under `name` on the HTTPS port, when a name is given). */
export function serveShowsPort(
  json: string,
  port: number,
  name?: string,
  servePort: number = DEFAULT_SERVE_PORT,
): boolean {
  const cfg = readConfig(json)
  if (!cfg) return false
  const web = cfg.Web
  if (typeof web !== 'object' || web === null) return false
  return Object.entries(web).some(
    ([hostPort, site]) =>
      (name === undefined
        ? Number(hostPort.slice(hostPort.lastIndexOf(':') + 1)) === servePort
        : hostPort === `${name}:${servePort}`) && loopbackTarget(site?.Handlers?.['/']?.Proxy) === port,
  )
}
