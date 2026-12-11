// The Mac's side of Nyx for the Memory view. The owner signs in once (PKCE through the relay's /oauth/nyx return address); the
// grant lives in this Mac's secret store, and the phone only ever asks this module to search or open. Nothing Nyx returns is logged
// or kept: a result goes into the one answer frame and no further. The relay hop is `nyx.connect` out and `nyx.callback` in.
import { createHash, randomBytes } from 'node:crypto'
import { NYX_BODY_MAX, NYX_RESULTS_MAX, NYX_SNIPPET_MAX, newUlid, type SecretStore } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { NyxAgents } from './nyx-agents/service.ts'
import { homeScopedStore } from './secrets/home-scope.ts'
import { openSecretStore } from './secrets/store.ts'

/** `state` is 32 random bytes, base64url, made by the caller; it is the only thing the browser's return is matched on. */
export const nyxConnectFrame = (
  now: number,
  a: { state: string; consumer: string; client_id: string; issuer: string },
) => ({ v: 1 as const, id: newUlid(), ts: new Date(now).toISOString(), type: 'nyx.connect' as const, ...a })

const SERVICE = 'talos-app.nyx'
/** One grant per consumer: the Memory view's (`memory`), and the one shared by the agents Nyx is added to (`agents`). */
export type NyxConsumer = { account: string; name: string }
const MEMORY: NyxConsumer = { account: 'memory', name: 'Talos Memory' }
export const AGENTS_CONSUMER: NyxConsumer = { account: 'agents', name: 'Talos agents' }
const PENDING_MS = 5 * 60_000
const b64 = (n: number) => randomBytes(n).toString('base64url')

type Grant = { issuer: string; client_id: string; access_token: string; refresh_token: string }
type Pending = { state: string; verifier: string; client_id: string; issuer: string; redirect: string; at: number }
type Item = {
  id: string
  title: string
  scope: 'mine' | 'team' | 'company'
  team_name: string | null
  citation: string
}
export type NyxResult = {
  state: 'ok' | 'signed_in' | 'signed_out' | 'expired' | 'timeout' | 'unavailable' | 'gone'
  url?: string
  items?: Array<Item & { snippet: string }>
  page?: Item & { body: string; source: string | null; version: number }
}

export type NyxDeps = {
  /** `memory.nyx_url`, as saved. */
  nyxUrl: () => string | undefined
  /** The relay's https address: Nyx sends the browser back to `<relay>/oauth/nyx`. */
  relayUrl: () => string
  secrets: () => Promise<SecretStore>
  /** Sends a frame to the relay; false when there is no socket. */
  send: (frame: ReturnType<typeof nyxConnectFrame>) => boolean
  fetch: typeof fetch
  now: () => number
  /** Fixed words and counts only: never a query, a result, a code or a token. */
  log: {
    warn(msg: string, fields?: Record<string, unknown>): void
    info(msg: string, fields?: Record<string, unknown>): void
  }
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.slice(0, max) : null)

/** One result's reference, or null for one this app cannot show (an unknown scope degrades that item, not the answer). */
function ref(v: unknown): Item | null {
  const o = (v ?? {}) as Record<string, unknown>
  const id = str(o.id, 64)
  const citation = str(o.citation, 2000)
  if (!id || !citation || (o.scope !== 'mine' && o.scope !== 'team' && o.scope !== 'company')) return null
  return { id, title: str(o.title, 300) ?? '', scope: o.scope, team_name: str(o.team_name, 200), citation }
}

export class NyxClient {
  private pending: Pending | undefined
  private flight: Promise<string | 'expired' | 'timeout'> | undefined
  /** Bumped when the owner signs out or a new sign-in is stored: a refresh that started before it must not write its result. */
  private gen = 0
  private tail: Promise<unknown> = Promise.resolve()

  /** Every write or delete of the grant runs through here, one after another: on a Keychain one is two calls, and they must not interleave. */
  private serial<T>(step: () => Promise<T>): Promise<T> {
    const run = this.tail.then(step, step)
    this.tail = run.catch(() => {})
    return run
  }

  constructor(
    private readonly d: NyxDeps,
    private readonly who: NyxConsumer = MEMORY,
  ) {}

  /** Is this the state of the sign-in this client sent the owner to? */
  owns(state: string): boolean {
    return this.pending?.state === state
  }

  /** Listed as `nyx-read/1` only when an address is saved. */
  get available(): boolean {
    return this.issuer() !== undefined
  }

  private issuer(): string | undefined {
    const u = this.d.nyxUrl()
    try {
      return u ? new URL(u).origin : undefined
    } catch {
      return undefined
    }
  }

  private listed = false
  private restart: (() => void) | undefined

  /** From start: what the next hello lists is `available` as it is now; `restart` makes the relay socket say it again. */
  watch(restart: () => void): void {
    this.listed = this.available
    this.restart = restart
  }

  /** After a config write: a saved or cleared address changes `nyx-read/1`, which is only said in a hello, so reconnect once. */
  configChanged(): void {
    if (!this.restart || this.available === this.listed) return
    this.listed = this.available
    this.restart()
  }

  private async load(): Promise<Grant | undefined> {
    const raw = await (await this.d.secrets()).get(SERVICE, this.who.account)
    try {
      const g = JSON.parse(raw ?? 'null') as Grant | null
      return g && g.issuer === this.issuer() && g.access_token && g.refresh_token ? g : undefined
    } catch {
      return undefined
    }
  }
  private async clear(): Promise<void> {
    await (await this.d.secrets()).delete(SERVICE, this.who.account)
  }

  /**
   * A call to Nyx: at most 10 s, and never past the deadline of the whole ask (25 s from its start, so search, refresh and retry
   * together stay under the relay's 30 s for an answer). Throws only for a network error or the time limit.
   */
  private go(url: string, init: RequestInit = {}, deadline = this.d.now() + 25_000): Promise<Response> {
    const left = deadline - this.d.now()
    if (left <= 0) return Promise.reject(new DOMException('deadline passed', 'TimeoutError'))
    return this.d.fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(10_000, left)) })
  }
  private form(url: string, body: Record<string, string>, deadline?: number): Promise<Response> {
    return this.go(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(),
      },
      deadline,
    )
  }

  async status(): Promise<NyxResult> {
    return { state: (await this.load()) ? 'signed_in' : 'signed_out' }
  }

  /** Registers a client, makes the verifier and state, tells the relay, and returns the address the owner opens. */
  async signIn(): Promise<NyxResult> {
    const issuer = this.issuer()
    if (!issuer) return { state: 'unavailable' }
    const redirect = `${this.d.relayUrl().replace(/\/+$/, '')}/oauth/nyx`
    try {
      const reg = await this.go(`${issuer}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          redirect_uris: [redirect],
          client_name: this.who.name,
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      })
      const client_id = reg.status === 201 ? str(((await reg.json()) as { client_id?: unknown }).client_id, 200) : null
      if (!client_id) return { state: 'unavailable' }
      const verifier = b64(32)
      const state = b64(32)
      // the sign-in is held in memory only; the verifier is never sent anywhere but Nyx's token address
      this.pending = { state, verifier, client_id, issuer, redirect, at: this.d.now() }
      if (!this.d.send(nyxConnectFrame(this.d.now(), { state, consumer: this.who.account, client_id, issuer })))
        return { state: 'unavailable' }
      const q = new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: redirect,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state,
        resource: `${issuer}/mcp`,
        scope: 'pages:read',
      })
      return { state: 'signed_out', url: `${issuer}/authorize?${q}` }
    } catch {
      return { state: 'timeout' }
    }
  }

  /** The relay's `nyx.callback`: checked against the one pending sign-in, then exchanged once. */
  async onCallback(cb: { state: string; code: string; iss: string }): Promise<void> {
    const p = this.pending
    if (!p || cb.state !== p.state || cb.iss !== p.issuer) return this.d.log.warn('nyx sign-in return refused')
    this.pending = undefined // used once, whatever the exchange says
    if (this.d.now() - p.at > PENDING_MS) return this.d.log.warn('nyx sign-in expired')
    try {
      const r = await this.form(`${p.issuer}/token`, {
        grant_type: 'authorization_code',
        code: cb.code,
        redirect_uri: p.redirect,
        client_id: p.client_id,
        code_verifier: p.verifier,
        resource: `${p.issuer}/mcp`,
      })
      const t = (r.ok ? await r.json() : {}) as { access_token?: unknown; refresh_token?: unknown }
      if (typeof t.access_token !== 'string' || typeof t.refresh_token !== 'string')
        return this.d.log.warn('nyx sign-in exchange refused', { status: r.status })
      const g: Grant = {
        issuer: p.issuer,
        client_id: p.client_id,
        access_token: t.access_token,
        refresh_token: t.refresh_token,
      }
      await this.serial(async () => {
        const store = await this.d.secrets()
        this.gen++
        await store.set(SERVICE, this.who.account, JSON.stringify(g))
      })
      this.d.log.info('nyx signed in')
    } catch {
      this.d.log.warn('nyx sign-in exchange failed')
    }
  }

  async signOut(): Promise<NyxResult> {
    this.gen++ // a refresh already running must not write its result back
    const g = await this.serial(async () => {
      const was = await this.load()
      await this.clear()
      return was
    })
    // best effort: the grant is already gone from this Mac
    if (g) await this.form(`${g.issuer}/revoke`, { client_id: g.client_id, token: g.refresh_token }).catch(() => {})
    return { state: 'signed_out' }
  }

  /**
   * One refresh at a time per grant: Nyx revokes the whole family when a spent refresh token comes back, so callers that
   * hit a 401 together share the one promise, and a caller that arrives later finds the rotated token already stored.
   */
  private refresh(stale: string, deadline?: number): Promise<string | 'expired' | 'timeout'> {
    this.flight ??= this.rotate(stale, deadline).finally(() => {
      this.flight = undefined
    })
    return this.flight
  }

  private async rotate(stale: string, deadline?: number): Promise<string | 'expired' | 'timeout'> {
    const gen = this.gen
    const g = await this.load()
    if (!g) return 'expired'
    if (g.access_token !== stale) return g.access_token // someone else already rotated it
    try {
      const r = await this.form(
        `${g.issuer}/token`,
        {
          grant_type: 'refresh_token',
          client_id: g.client_id,
          refresh_token: g.refresh_token,
          resource: `${g.issuer}/mcp`,
        },
        deadline,
      )
      // Nyx busy or slow, not a refusal: the grant may still be good
      if (r.status >= 500 || r.status === 408 || r.status === 429) return 'timeout'
      const t = (r.ok ? await r.json() : {}) as { access_token?: unknown; refresh_token?: unknown }
      if (typeof t.access_token !== 'string' || typeof t.refresh_token !== 'string')
        return this.lost('nyx refresh refused', gen)
      const next = { ...g, access_token: t.access_token, refresh_token: t.refresh_token }
      return await this.serial(async () => {
        // the owner signed out, or signed in again, while Nyx was answering: this result is not theirs to write back
        if (gen !== this.gen) return (await this.load())?.access_token ?? 'expired'
        // stored before anyone is released: a spent refresh token must never be sent again
        await (await this.d.secrets()).set(SERVICE, this.who.account, JSON.stringify(next))
        return next.access_token
      })
    } catch (e) {
      return (e as { name?: string }).name === 'TimeoutError' || e instanceof TypeError
        ? 'timeout'
        : this.lost('nyx refresh failed', gen)
    }
  }
  /** The grant cannot be renewed: signed out. */
  private async lost(why: string, gen: number): Promise<'expired'> {
    this.d.log.warn(why)
    await this.serial(async () => {
      if (gen === this.gen) await this.clear()
    }).catch(() => {})
    return 'expired'
  }

  /** A read with the grant's bearer token, one refresh and one retry on a 401. */
  private async read(
    path: string,
    params: Record<string, string>,
  ): Promise<{ state: NyxResult['state']; json?: unknown }> {
    const gen = this.gen
    const deadline = this.d.now() + 25_000
    const g = await this.load()
    if (!g) return { state: 'signed_out' }
    let token = g.access_token
    const url = `${g.issuer}${path}?${new URLSearchParams(params)}`
    for (let attempt = 0; ; attempt++) {
      let r: Response
      try {
        r = await this.go(url, { headers: { authorization: `Bearer ${token}` } }, deadline)
      } catch {
        return { state: 'timeout' }
      }
      if (r.status === 401) {
        if (attempt > 0) return { state: await this.lost('nyx refused a fresh token', gen) }
        const next = await this.refresh(token, deadline)
        if (next === 'expired' || next === 'timeout') return { state: next }
        token = next
        continue
      }
      if (r.status === 404) return { state: 'gone' }
      if (!r.ok) return { state: 'unavailable' }
      try {
        return { state: 'ok', json: await r.json() }
      } catch {
        return { state: 'timeout' } // the body did not arrive in time
      }
    }
  }

  /**
   * An access token that is good for at least a minute, refreshed first when it is not (its expiry is read from the token Nyx
   * issued, never trusted for anything else). 'signed_out' when there is no grant; the same words as a read otherwise.
   */
  async token(): Promise<string | 'signed_out' | 'expired' | 'timeout'> {
    const g = await this.load()
    if (!g) return 'signed_out'
    let exp = 0
    try {
      exp = Number(JSON.parse(Buffer.from(g.access_token.split('.')[1] ?? '', 'base64url').toString()).exp) * 1000
    } catch {
      // not a readable token: it is refreshed
    }
    return exp - this.d.now() > 60_000 ? g.access_token : this.refresh(g.access_token)
  }

  async search(q: string): Promise<NyxResult> {
    const r = await this.read('/read/search', { q, limit: String(NYX_RESULTS_MAX) })
    if (r.state === 'gone') return { state: 'unavailable' }
    if (r.state !== 'ok') return { state: r.state }
    const raw = ((r.json as { items?: unknown })?.items ?? []) as unknown[]
    const items = (Array.isArray(raw) ? raw : []).slice(0, NYX_RESULTS_MAX).flatMap((v) => {
      const i = ref(v)
      return i ? [{ ...i, snippet: str((v as { snippet?: unknown }).snippet, NYX_SNIPPET_MAX) ?? '' }] : []
    })
    return { state: 'ok', items }
  }

  async open(id: string): Promise<NyxResult> {
    const r = await this.read('/read/open', { id })
    if (r.state !== 'ok') return { state: r.state }
    const o = (r.json ?? {}) as Record<string, unknown>
    const i = ref(o)
    if (!i) return { state: 'unavailable' }
    const version = typeof o.version === 'number' && Number.isInteger(o.version) && o.version >= 0 ? o.version : 0
    return { state: 'ok', page: { ...i, body: str(o.body, NYX_BODY_MAX) ?? '', source: str(o.source, 500), version } }
  }

  /** The signed `nyx.read` the phone sent, answered. */
  handle(f: { op: string; q?: string | undefined; page_id?: string | undefined }): Promise<NyxResult> {
    if (f.op === 'status') return this.status()
    if (f.op === 'signin') return this.signIn()
    if (f.op === 'signout') return this.signOut()
    if (f.op === 'search') return f.q ? this.search(f.q) : Promise.resolve({ state: 'unavailable' })
    return f.page_id ? this.open(f.page_id) : Promise.resolve({ state: 'unavailable' })
  }
}

/** The live wiring: this home's secret store, opened on first use, the saved address, and the relay socket. */
export function nyxFor(ctx: BridgeContext, who?: NyxConsumer): NyxClient {
  const home = ctx.env.home
  let store: Promise<SecretStore> | undefined
  return new NyxClient(
    {
      nyxUrl: () => ctx.config.config.memory?.nyx_url,
      relayUrl: () => ctx.env.relayUrl ?? '',
      secrets: () => {
        // a store that failed to open is tried again next time
        store ??= openSecretStore({ home }).then((s) => homeScopedStore(s, home, { kind: 'nyx' }))
        return store.catch((e) => {
          store = undefined
          throw e
        })
      },
      send: (f) => ctx.transport.sendEphemeral(f),
      fetch,
      now: () => ctx.clock.now(),
      log: ctx.log,
    },
    who,
  )
}

/** At start: this Mac's Nyx client (a thread's own bridge has none) and the one hook the relay's `nyx.callback` goes to. */
export function nyxHook(
  ctx: BridgeContext,
  client: { restartNow(o?: { keepKey?: boolean }): Promise<void> },
): (cb: { state: string; code: string; iss: string }) => void {
  if (!ctx.env.workerThread) {
    ctx.nyxRead ??= nyxFor(ctx)
    ctx.nyxAgents ??= new NyxAgents(ctx, nyxFor(ctx, AGENTS_CONSUMER))
    ctx.nyxRead.watch(() => void client.restartNow({ keepKey: true }))
  }
  // the sign-in that sent the owner out is the one that takes the return: Memory's or the agents'
  return (cb) => void (ctx.nyxAgents?.client.owns(cb.state) ? ctx.nyxAgents.client : ctx.nyxRead)?.onCallback(cb)
}
