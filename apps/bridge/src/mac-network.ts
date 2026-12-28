// A company network: the proxy set in the Mac's network settings, and the certificates the Mac itself trusts (#2506). Bun reads
// neither. Checking is never turned off: the Mac's own list of trusted certificates is only added to Bun's.
import { execFile } from 'node:child_process'
import { getCACertificates } from 'node:tls'
import { ownServerPin } from './own-server-files.ts'
import { proxyExcluded } from './supervisor/api-reach.ts'

type Env = Record<string, string | undefined>
/** `file`: the Mac takes its proxy from an automatic file (PAC, WPAD). It is a program, so Talos doesn't run it; it only says so. */
export type MacProxy = { url: string | undefined; except: string[]; exceptSimple: boolean; file: boolean }
export type NetworkOptions = { proxy?: string; tls?: { ca: string[] } }

const NO_PROXY_SET: MacProxy = { url: undefined, except: [], exceptSimple: false, file: false }

/** What `scutil --proxy` prints. Only its top level counts: the same names come again, deeper, for each network connection. */
export function parseMacProxy(text: string): MacProxy {
  const top = (name: string) => new RegExp(`^ {2}${name} : (.*)$`, 'm').exec(text)?.[1]?.trim()
  const list = /^ {2}ExceptionsList : <array> \{\n([\s\S]*?)^ {2}\}/m.exec(text)?.[1] ?? ''
  const host = top('HTTPSProxy')
  const port = Number(top('HTTPSPort') ?? 80)
  const on = top('HTTPSEnable') === '1' && !!host && Number.isInteger(port) && port > 0 && port < 65536
  const url = `http://${host?.includes(':') ? `[${host}]` : host}:${port}`
  return {
    url: on && URL.canParse(url) ? url : undefined,
    except: [...list.matchAll(/^ {4}\d+ : (.+)$/gm)].map((m) => (m[1] as string).trim().toLowerCase()),
    exceptSimple: top('ExcludeSimpleHostnames') === '1',
    file: top('ProxyAutoConfigEnable') === '1' || top('ProxyAutoDiscoveryEnable') === '1',
  }
}

/** Read again each time (a few ms), so a laptop that leaves the office stops using the office's proxy. */
export function readMacProxy(): Promise<MacProxy> {
  if (process.platform !== 'darwin') return Promise.resolve(NO_PROXY_SET)
  return new Promise((done) => {
    execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 2000 }, (e, out) =>
      done(e ? NO_PROXY_SET : parseMacProxy(out)),
    )
  })
}

const isLocal = (host: string) => host === 'localhost' || host === '[::1]' || /^127\./.test(host)

/** An exception as the Mac's settings write it: a host, or a pattern with `*`. */
const matches = (host: string, pattern: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`).test(host)

/** The proxy for a secure address: the one the environment names, else the Mac's own. */
export async function proxyFor(
  address: string,
  env: Env = process.env,
  mac: () => Promise<MacProxy> = readMacProxy,
): Promise<string | undefined> {
  const u = new URL(address)
  const host = u.hostname.toLowerCase()
  if ((u.protocol !== 'https:' && u.protocol !== 'wss:') || isLocal(host)) return undefined
  if (proxyExcluded(host, env.no_proxy || env.NO_PROXY)) return undefined
  const named = (env.https_proxy || env.HTTPS_PROXY || '').trim()
  if (named) return /^https?:\/\//i.test(named) && URL.canParse(named) ? named : undefined
  const m = await mac()
  if (m.exceptSimple && !host.includes('.')) return undefined
  return m.except.some((p) => matches(host, p)) ? undefined : m.url
}

/** `usual` with what the Mac trusts besides; undefined when that adds nothing, so an ordinary Mac connects exactly as before. */
export function withMacCertificates(usual: readonly string[], mac: readonly string[]): string[] | undefined {
  const known = new Set(usual.map((c) => c.trim()))
  const extra = mac.filter((c) => !known.has(c.trim()))
  return extra.length ? [...usual, ...extra] : undefined
}

let trusted: { ca: string[] | undefined; mac?: string[] } | undefined
/** Read once: Bun keeps the Mac's list for as long as it runs. Certificates named by hand are left to Bun. */
function certificates(): string[] | undefined {
  if (process.platform !== 'darwin' || process.env.SSL_CERT_FILE || process.env.SSL_CERT_DIR) return undefined
  if (!trusted) {
    try {
      const mac = getCACertificates('system')
      trusted = { ca: withMacCertificates(getCACertificates('default'), mac), mac }
    } catch {
      trusted = { ca: undefined } // the Mac's list can't be read: Bun's own certificates alone, never fewer checks
    }
  }
  return trusted.ca
}

/** The Mac's list as this process read it; undefined when it uses none. A later change to it: new-certificates.ts. */
export const macCertificatesRead = (): readonly string[] | undefined => trusted?.mac

/** What one connection to `address` needs on this network, for `fetch` and `WebSocket` alike. */
export async function networkOptions(address: string): Promise<NetworkOptions> {
  const u = new URL(address)
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') return {}
  if (isLocal(u.hostname)) {
    const pin = ownServerPin(address) // the server inside the Mac app: its own certificate and no other
    return pin ? { tls: { ca: [pin] } } : {}
  }
  const [proxy, ca] = [await proxyFor(address), certificates()]
  return { ...(proxy ? { proxy } : {}), ...(ca ? { tls: { ca } } : {}) }
}

/** How long one look at the server's health page may take. */
export const PROBE_TIMEOUT_MS = 5_000

/** The way that last worked; undefined until one has. */
let knownViaProxy: boolean | undefined
/** The way the live connection last opened: the next ordinary request starts with it. */
export function socketOpened(viaProxy: boolean): void {
  knownViaProxy = viaProxy
}

/** What on the network turns Talos away: the proxy's no, its wish for a password, a certificate this Mac doesn't trust, a proxy file. */
export type NetworkBlock = 'refused' | 'password' | 'certificate' | 'file'

/** What people read then, and what they can send their IT team. `to`: the server's address, where it may be named. */
export function blockWords(block: NetworkBlock, to = 'our Talos server'): { reason: string; ask: string } {
  const say = (reason: string, please: string) => ({ reason, ask: `Ask your IT team: "${please}"` })
  switch (block) {
    case 'refused':
      return say('Your network does not let Talos through.', allowPlease(to))
    case 'password':
      return say(
        "Your network asks for a password that Talos can't give.",
        `Please let this Mac reach ${to} without a proxy password.`,
      )
    case 'certificate':
      return say(
        "Something on your network opens secure connections, and this Mac doesn't trust it.",
        `Please leave connections to ${to} unopened, or install your certificate on this Mac.`,
      )
    case 'file':
      return say(
        "Talos can't get through directly, and this Mac's proxy comes from an automatic file, which Talos can't read yet.",
        `Please enter the proxy for ${to} by hand in this Mac's network settings.`,
      )
  }
}
const allowPlease = (to: string) => `Please let this Mac reach ${to} on port 443, WebSocket included.`

/** A certificate this Mac has no reason to trust: a sign-in page's own, an inspecting proxy's, or a broken chain. */
export const UNKNOWN_CERT_CODES: ReadonlySet<unknown> = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
])

const noted = new WeakMap<object, NetworkBlock>()
function viaProxyFailed(error: unknown): void {
  if (UNKNOWN_CERT_CODES.has((error as Failure)?.code)) noted.set(error as object, 'certificate')
}

/** What on the network stopped it, when that is known: nothing the owner's link or internet connection can change. */
export function networkBlocks(error: unknown): NetworkBlock | undefined {
  if (proxyRefused(error)) return (error as Failure)?.status === 407 ? 'password' : 'refused'
  return error && typeof error === 'object' ? noted.get(error) : undefined
}

/** What the join says when the network itself turned it away. Any certificate this Mac doesn't trust counts, with or without a proxy. */
export function blockedWhy(error: unknown, host: string): string | undefined {
  const block = networkBlocks(error) ?? (UNKNOWN_CERT_CODES.has((error as Failure)?.code) ? 'certificate' : undefined)
  if (!block) return undefined
  const { reason, ask } = blockWords(block, host)
  return `${reason} ${ask}`
}

/** Which way the server's own health answer comes back, direct first. A portal's page or a proxy's error is no answer. */
export async function answeringWay(
  address: string,
  { proxy, ...direct }: NetworkOptions,
  get: (url: URL, init: RequestInit) => Promise<Response> = fetch,
  blocked?: (error: unknown) => void,
): Promise<boolean | undefined> {
  const url = new URL('/healthz', address)
  url.protocol = 'https:'
  for (const viaProxy of [false, true]) {
    try {
      const res = await get(url, {
        ...direct,
        ...(viaProxy ? { proxy } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      } as RequestInit)
      const body = (await res.json().catch(() => null)) as { ok?: unknown } | null
      if (res.status === 200 && body?.ok === true) return viaProxy
    } catch (e) {
      // no answer this way
      if (!viaProxy) continue
      viaProxyFailed(e)
      if (networkBlocks(e)) blocked?.(e)
    }
  }
  return undefined
}

const environmentProxy = () => !!(process.env.https_proxy || process.env.HTTPS_PROXY)

let looked: Promise<void> | undefined
let blockedAtLook: unknown
/**
 * The way to start on when a wrong first try would cost something: the known one, else looked for once in this process.
 * Only a proxy from the Mac's settings is worth the look. Neither way answering means direct.
 */
export async function startingWay(address: string, options: NetworkOptions): Promise<boolean> {
  if (knownViaProxy === undefined && options.proxy && !environmentProxy()) {
    looked ??= answeringWay(address, options, fetch, (e) => {
      blockedAtLook = e
    }).then((way) => {
      knownViaProxy ??= way
    })
    await looked
  }
  return knownViaProxy ?? false
}

type Failure = { code?: unknown; status?: unknown } | null | undefined

/** The network's proxy itself said no. Its other answers (502, 503, 504) can be a server that is down. */
export function proxyRefused(error: unknown): boolean {
  const e = error as Failure
  return e?.code === 'ERR_PROXY_TUNNEL' && (e.status === 403 || e.status === 407)
}

/** Failures that happen while connecting, so the request can't have reached the server. A timeout or a reset could have. */
const NOT_SENT =
  /^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|ECONNREFUSED|ERR_PROXY_TUNNEL|UNABLE_TO_\w+|SELF_SIGNED_\w+|DEPTH_ZERO_\w+|CERT_\w+|ERR_TLS_\w+)$/

/** Failures a network that only lets its proxy out gives a direct try. */
const NO_WAY = /^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|ECONNREFUSED|ECONNRESET|ConnectionRefused|FailedToOpenSocket)$/

const limits = new WeakMap<AbortSignal, number>()
/** A request's time limit. A caller's cancel ends the request; after a time limit the other way still gets all of it. */
export function timeLimit(ms: number): AbortSignal {
  const signal = AbortSignal.timeout(ms)
  limits.set(signal, ms)
  return signal
}

/**
 * `fetch` to the Talos server: one way (direct, or the Mac's proxy), and the other only when the first got no response and
 * repeating is harmless. A `timeLimit`, or `signalForTry`, gives each way its own time. A proxy the environment names is
 * left to Bun.
 */
export async function fetchEitherWay(
  input: string | URL,
  init?: RequestInit,
  signalForTry?: () => AbortSignal,
  options: (address: string) => Promise<NetworkOptions> = networkOptions,
  mac: () => Promise<MacProxy> = readMacProxy,
): Promise<Response> {
  const { proxy, ...direct } = await options(String(input))
  let perTry = signalForTry
  const go = (viaProxy: boolean) =>
    fetch(input, {
      ...init,
      ...direct,
      ...(viaProxy ? { proxy } : {}),
      ...(perTry ? { signal: perTry() } : {}),
    } as RequestInit).catch((e) => {
      if (viaProxy || environmentProxy()) viaProxyFailed(e)
      throw e
    })
  if (environmentProxy()) return go(false)
  if (!proxy)
    return go(false).catch(async (e) => {
      const u = new URL(input)
      const cancelled = init?.signal?.aborted && !limits.has(init.signal)
      const noWay = e?.name === 'TimeoutError' || NO_WAY.test(String(e?.code))
      const far = u.protocol === 'https:' && !isLocal(u.hostname)
      if (far && noWay && !cancelled && (await mac()).file) noted.set(e, 'file')
      throw e
    })
  const given = init?.signal
  const ms = given ? limits.get(given) : undefined
  if (ms !== undefined) perTry ??= () => AbortSignal.timeout(ms)
  const harmless = /^(GET|HEAD)$/i.test(init?.method ?? 'GET')
  // what may not be repeated has to start on the right way
  const first = harmless ? (knownViaProxy ?? false) : await startingWay(String(input), { proxy, ...direct })
  try {
    return await go(first)
  } catch (e) {
    if (given?.aborted && ms === undefined) throw e // cancelled
    if (!harmless && !NOT_SENT.test(String((e as Failure)?.code)))
      throw (knownViaProxy === undefined && blockedAtLook) || e
    try {
      return await go(!first)
    } catch (second) {
      const [directError, proxyError] = first ? [second, e] : [e, second]
      throw networkBlocks(proxyError) ? proxyError : directError
    }
  }
}

export const networkFetch = ((input: string | URL, init?: RequestInit) => fetchEitherWay(input, init)) as typeof fetch

/** How long an agent's start may wait for the program's own server. */
const DIRECT_TRY_MS = 3_000

/** Does `server` itself answer without a proxy? A network's own page or its no is no answer. */
async function answersDirectly(server: string): Promise<boolean> {
  const ca = certificates()
  const init = { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(DIRECT_TRY_MS) } as const
  const res = await fetch(server, { ...init, ...(ca ? { tls: { ca } } : {}) } as RequestInit).catch(() => null)
  return !!res && (res.ok || res.status === 404)
}

/**
 * For an agent's program that finds no direct way to its own `server`: the port its lock lets out, and `env` with the Mac's proxy.
 * Looked at anew at each start, and only where a proxy is set by hand. A proxy the environment names is used without a try, which
 * would go through it too.
 */
export async function programProxy(
  env: Record<string, string>,
  server: string,
  mac = readMacProxy,
  direct = answersDirectly,
): Promise<{ proxy?: { port: number; env: Record<string, string> } }> {
  const m = await mac()
  if (!m.url) return {}
  const named = environmentProxy() || (await withMacProxy(env, async () => m)) === env
  if (!named && (await direct(server))) return {}
  const port = Number(new URL(m.url).port) || 80
  return { proxy: { port, env: (await withMacProxy(env, async () => m)) as Record<string, string> } }
}

/** `env` with the Mac's proxy, for a download another program makes; one the environment already names stays. */
export async function withMacProxy(env: NodeJS.ProcessEnv, mac = readMacProxy): Promise<NodeJS.ProcessEnv> {
  if (env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY) return env
  const m = await mac()
  if (!m.url) return env
  // curl knows a domain as `.example.com`; an entry it can't read (a range, another pattern) is left out
  const except = m.except.map((e) => e.replace(/^\*\./, '.')).filter((e) => !/[*/,\s]/.test(e))
  const no = [env.no_proxy || env.NO_PROXY, 'localhost', '127.0.0.1', ...except].filter(Boolean).join(',')
  return { ...env, HTTPS_PROXY: m.url, NO_PROXY: no, no_proxy: no }
}
