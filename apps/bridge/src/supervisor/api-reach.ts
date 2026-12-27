// A cheap "can this computer reach Claude's API host at all" check for Main (#1898). The SDK reports its first connection error
// late, because a dropped TCP connect hangs instead of failing. So when a turn has been silent for a while, Main opens one
// connection (TCP, then TLS where the target speaks it), sends nothing, closes it, and learns the answer in seconds.
import { isIP, connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

/** Silence from Claude, with a turn outstanding, before the first check. */
export const REACH_SILENT_S = 8
/** Between checks while they keep failing once marked. */
export const REACH_RECHECK_S = 10
/** After a first failure: the second look comes sooner, and only two failures in a row count. */
export const REACH_SECOND_S = 3
/** After a wake from sleep: Wi-Fi takes a few seconds to rejoin, so a check that fails within this time says nothing (#2023). */
export const REACH_WAKE_GRACE_S = 10
/** A connect that has not finished by then has failed. */
export const REACH_TIMEOUT_MS = 4000

export type ReachTarget = { host: string; port: number; tls: boolean }
/** Opens a connection to the target and closes it again; false for any failure or the time limit. Sends nothing. */
export type ConnectFn = (target: ReachTarget, timeoutMs: number) => Promise<boolean>

type Env = Record<string, string | undefined>
const DEFAULT_BASE = 'https://api.anthropic.com'

const on = (v: string | undefined) => !!v && !['0', 'false', 'no'].includes(v.trim().toLowerCase())
const urlOf = (v: string): URL | undefined => {
  try {
    return new URL(v)
  } catch {
    return undefined
  }
}
/** NO_PROXY: `*`, a host, or a domain (a leading dot or `*.` is allowed); a port part is ignored. */
export function proxyExcluded(host: string, list: string | undefined): boolean {
  for (const raw of (list ?? '').split(/[,\s]+/)) {
    const entry = raw
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/^\*?\./, '')
    if (!entry) continue
    if (entry === '*' || host === entry || host.endsWith(`.${entry}`)) return true
  }
  return false
}

/**
 * The host Main's connection goes to, from the environment Main runs with. undefined when it cannot be judged (then no check is
 * made): a bedrock, vertex or foundry provider, a base url that is not https, a proxy that is not an http or https proxy
 * (socks, a PAC script, a bare host), or an unreadable url.
 */
export function reachTarget(env: Env): ReachTarget | undefined {
  if (on(env.CLAUDE_CODE_USE_BEDROCK) || on(env.CLAUDE_CODE_USE_VERTEX) || on(env.CLAUDE_CODE_USE_FOUNDRY))
    return undefined
  const base = urlOf(env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_BASE)
  if (base?.protocol !== 'https:' || !base.hostname) return undefined
  const host = base.hostname.toLowerCase()
  const proxy = (env.HTTPS_PROXY || env.https_proxy || '').trim()
  const noProxy = env.NO_PROXY ?? env.no_proxy
  if (!proxy) {
    // an http proxy alone: which route Main's https traffic takes is not known
    if ((env.HTTP_PROXY || env.http_proxy || '').trim() && !proxyExcluded(host, noProxy)) return undefined
    // only a proxy of another kind set elsewhere (ALL_PROXY): Main's route is not known
    if ((env.ALL_PROXY || env.all_proxy || '').trim() && !proxyExcluded(host, noProxy)) return undefined
    return { host: base.hostname, port: base.port ? Number(base.port) : 443, tls: true }
  }
  if (proxyExcluded(host, noProxy)) return { host: base.hostname, port: base.port ? Number(base.port) : 443, tls: true }
  const p = urlOf(proxy)
  if (!p?.hostname || (p.protocol !== 'http:' && p.protocol !== 'https:')) return undefined
  const tls = p.protocol === 'https:'
  return { host: p.hostname, port: p.port ? Number(p.port) : tls ? 443 : 80, tls }
}

/** The real connect: no request, no credentials, no certificate verdict (only that the far end answers). */
export const connectOnce: ConnectFn = (target, timeoutMs) =>
  new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    const host = target.host.replace(/^\[|\]$/g, '')
    const socket = target.tls
      ? tlsConnect({
          host,
          port: target.port,
          rejectUnauthorized: false,
          ...(isIP(host) ? {} : { servername: host }),
        })
      : netConnect({ host, port: target.port })
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once(target.tls ? 'secureConnect' : 'connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('close', () => finish(false))
  })

export type ReachInput = {
  /** A turn is outstanding. */
  outstanding: boolean
  /** Monotonic seconds. */
  now: number
  /** Monotonic seconds of the last thing heard from Claude (or the turn's start). */
  lastOutput: number
  /** Main's environment with the settings' env blocks on top; asked only when a check is due. undefined: cannot be judged. */
  env: () => Env | undefined
  /** The computer woke from sleep moments ago (REACH_WAKE_GRACE_S). Asked again when a check fails: the sleep may have cut it off. */
  waking?: () => boolean
}

export class ReachProbe {
  private nextAt: number | undefined
  private busy = false
  private reached = false
  private failed = 0
  private generation = 0
  constructor(private readonly connect: ConnectFn) {}
  /** Output arrived or a turn began: the silence starts again. A check still in flight is dropped. */
  reset() {
    this.generation++
    this.nextAt = undefined
    this.reached = false
    this.failed = 0
    this.busy = false
  }
  /**
   * One look. 'down': two connects in a row failed (or one more after that). 'up': it succeeded (no more checks until output ends the silence).
   * undefined: nothing was checked, the answer was dropped because output came first, or it failed just after a wake.
   */
  async check(i: ReachInput): Promise<'down' | 'up' | undefined> {
    if (!i.outstanding || this.busy || this.reached) return undefined
    const waking = i.waking?.() ?? false
    if (waking && this.failed) {
      // failures from before the sleep say nothing about now; a mark they made is looked at again soon
      this.failed = 0
      this.nextAt = Math.min(this.nextAt ?? i.now, i.now + REACH_SECOND_S)
    }
    if (this.nextAt === undefined ? i.now - i.lastOutput < REACH_SILENT_S : i.now < this.nextAt) return undefined
    const env = i.env()
    const target = env && reachTarget(env)
    if (!target) {
      this.nextAt = i.now + REACH_RECHECK_S // not judged: ask again in 10 s, not on every tick
      return undefined
    }
    const mine = this.generation
    this.busy = true
    let ok = false
    try {
      ok = await this.connect(target, REACH_TIMEOUT_MS)
    } catch {
      ok = false
    }
    if (mine !== this.generation) return undefined
    this.busy = false
    if (ok) {
      this.reached = true
      return 'up'
    }
    if (waking || i.waking?.()) {
      this.failed = 0
      this.nextAt = i.now + REACH_SECOND_S
      return undefined
    }
    // one failure may be a slow link: a second look comes soon, and two in a row make it down
    this.failed++
    this.nextAt = i.now + (this.failed < 2 ? REACH_SECOND_S : REACH_RECHECK_S)
    return this.failed < 2 ? undefined : 'down'
  }
}
