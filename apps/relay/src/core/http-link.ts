// The app's live connection over plain HTTPS, for a network that blocks WebSockets (#2320). It is /ws by another road: the
// same session, Origin and hello checks, the same hub code behind it, the same frames, order and limits. Only the bytes
// travel differently: the app posts what it sends and keeps one long request open for what it is sent.
// Stricter than /ws in one point: a device the Mac has not pinned gets no link at all.
import { randomBytes } from 'node:crypto'
import { MAX_FRAME_BYTES, routes as protocolRoutes, WS_CLOSE } from '@talos-app/protocol'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { guardWsUpgrade, rateLimit, requireCsrf, type Session, sessionPinned } from '../auth/contract.ts'
import type { AppEnv, Clock, RelayServices } from '../services.ts'
import { idleBodyTimeout, limitBody, originalRequest } from './body-guard.ts'
import { runtimeOf } from './runtime.ts'

/** How long a request for news waits before it is answered with none: shorter than the usual 30 s idle limit of a proxy. */
const HOLD_MS = 20_000
/** With no request for news for this long, the app is gone. */
const GONE_MS = 30_000
/** The same after its open request was cut off (the page closed, or a blip: the app asks again after a second or two). */
const CUT_MS = 6_000
/** About this much goes into one answer; the rest waits for the next request. The app reads an answer whole, so on a slow line a big one is a long silence. */
const ANSWER_BYTES = 128 * 1024
/** An app this far behind is let go; it catches up on its next connection. */
const MAX_WAITING_BYTES = 16 * 1024 * 1024
/** One full frame inside a JSON string (each quote and backslash doubles), plus the envelope. */
const SEND_BODY_BYTES = 2 * MAX_FRAME_BYTES + 1024

type Answer = { frames: string[]; close?: { code: number; reason?: string } }
type Link = {
  id: string
  sessionId: string
  clock: Clock
  handle: { onMessage(text: string): void; onClose(): void }
  out: string[]
  outBytes: number
  /** Something was given to the app: its first frame, `ready`, goes alone, because the app gives up on a link that is not ready in time. */
  begun: boolean
  /** The number of the last batch taken from the app, and of the last answer given: a repeated request changes nothing. */
  taken: number
  answered: number
  lastAnswer: Answer | null
  closed: Answer['close'] | null
  /** Ends the waiting request: `true` to answer it, `false` when nobody is there to read an answer. */
  wake: ((answer: boolean) => void) | null
  goneTimer: unknown
}
type Links = { open: Map<string, Link>; stopping: boolean }

const tables = new WeakMap<RelayServices, Links>()
const linksOf = (s: RelayServices): Links => {
  let t = tables.get(s)
  if (!t) {
    t = { open: new Map(), stopping: false }
    tables.set(s, t)
  }
  return t
}

function shut(l: Link, code: number, reason?: string): void {
  if (l.closed) return
  l.closed = { code, ...(reason ? { reason } : {}) }
  queueMicrotask(() => l.handle.onClose()) // later, as a socket's close event is
  l.wake?.(true)
}

function drop(t: Links, l: Link, code = 1006): void {
  l.clock.clearTimeout(l.goneTimer)
  t.open.delete(l.id)
  shut(l, code)
}

function armGone(t: Links, l: Link, ms: number): void {
  l.clock.clearTimeout(l.goneTimer)
  if (t.open.has(l.id) && !t.stopping) l.goneTimer = l.clock.setTimeout(() => drop(t, l), ms)
}

/** The relay stops: every link hears "restarting" like the sockets do. True when there was one to tell. */
export function closeLinks(s: RelayServices): boolean {
  const t = linksOf(s)
  t.stopping = true
  for (const l of t.open.values()) {
    l.clock.clearTimeout(l.goneTimer)
    shut(l, WS_CLOSE.RESTARTING, 'restarting') // still listed: an app between two requests gets the word on its next one
  }
  return t.open.size > 0
}

function open(s: RelayServices, session: Session, ip: string): string {
  const t = linksOf(s)
  const began = s.clock.now()
  const l: Link = {
    id: randomBytes(32).toString('base64url'),
    sessionId: session.sessionId,
    clock: s.clock,
    handle: { onMessage: () => {}, onClose: () => {} },
    out: [],
    outBytes: 0,
    begun: false,
    taken: 0,
    answered: 0,
    lastAnswer: null,
    closed: null,
    wake: null,
    goneTimer: null,
  }
  t.open.set(l.id, l)
  const handle = runtimeOf(s).hub.attachApp(
    {
      send(text) {
        if (l.closed) return
        l.out.push(text)
        l.outBytes += Buffer.byteLength(text)
        if (l.outBytes > MAX_WAITING_BYTES) drop(t, l)
        else l.wake?.(true)
      },
      close: (code, reason) => shut(l, code, reason),
      terminate: () => drop(t, l),
      bufferedAmount: () => l.outBytes,
    },
    { session, ip },
  )
  l.handle = {
    onMessage: handle.onMessage,
    onClose() {
      s.log.info(
        { role: 'app', over: 'https', close_code: l.closed?.code, open_ms: s.clock.now() - began },
        'socket closed',
      )
      handle.onClose()
    },
  }
  armGone(t, l, GONE_MS)
  return l.id
}

/** The next answer for the app, or null when there is nobody to give it to. `n` is the number of the answer it asks for. */
async function next(t: Links, l: Link, n: number, signal: AbortSignal): Promise<Answer | null> {
  if (n === l.answered && l.lastAnswer) return l.lastAnswer // the first one was lost on the way
  if (n !== l.answered + 1) {
    drop(t, l)
    return null
  }
  l.wake?.(false) // the app asks again: the older request's connection is dead
  l.clock.clearTimeout(l.goneTimer)
  if (l.out.length === 0 && !l.closed) {
    const answer = await new Promise<boolean>((resolve) => {
      const cut = () => done(false)
      const done = (v: boolean) => {
        if (l.wake !== done) return
        l.wake = null
        l.clock.clearTimeout(hold)
        signal.removeEventListener('abort', cut)
        resolve(v)
      }
      const hold = l.clock.setTimeout(() => done(true), HOLD_MS)
      l.wake = done
      if (signal.aborted) cut()
      else signal.addEventListener('abort', cut)
    })
    if (!answer) {
      if (!l.wake && l.answered < n) armGone(t, l, CUT_MS)
      return null
    }
  }
  const frames: string[] = []
  let bytes = 0
  while (l.out.length > 0 && (bytes === 0 || bytes + Buffer.byteLength(l.out[0] as string) <= ANSWER_BYTES)) {
    const text = l.out.shift() as string
    bytes += Buffer.byteLength(text)
    frames.push(text)
    if (!l.begun) break
  }
  l.outBytes -= bytes
  l.begun ||= frames.length > 0
  l.answered = n
  l.lastAnswer = { frames, ...(l.closed && l.out.length === 0 ? { close: l.closed } : {}) }
  armGone(t, l, GONE_MS)
  return l.lastAnswer
}

const sessions = new WeakMap<Request, Session>()

/** What /ws checks before it upgrades, on every request; then the device's pin. Never counts as the person using the device. */
const guard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await guardWsUpgrade(c)
  if (session instanceof Response) return session
  if (!sessionPinned(session)) return c.json({ error: 'device_not_pinned' }, 403)
  sessions.set(originalRequest(c), session)
  await next()
}

export function httpLinkRoutes(ipOf: (c: Context<AppEnv>) => string): Hono<AppEnv> {
  const r = new Hono<AppEnv>()
  const noStore = { 'Cache-Control': 'no-store' }

  r.post('/api/link', rateLimit('ws'), guard, requireCsrf, (c) => {
    const s = c.get('services')
    const session = sessions.get(originalRequest(c))
    if (!session) return c.json({ error: 'unauthorized' }, 401)
    if (linksOf(s).stopping) return c.json({ error: 'restarting' }, 503)
    return c.json({ id: open(s, session, ipOf(c)) }, 200, noStore)
  })

  /** The link the body names, if this very session opened it. */
  const linkOf = (c: Context<AppEnv>, id: string): Link | null => {
    const session = sessions.get(originalRequest(c))
    const l = linksOf(c.get('services')).open.get(id)
    return l && session && l.sessionId === session.sessionId ? l : null
  }

  r.post(
    '/api/link/send',
    guard,
    requireCsrf,
    limitBody(() => SEND_BODY_BYTES),
    idleBodyTimeout(undefined, undefined, { stopWhenBodyIn: true }),
    async (c) => {
      const body = protocolRoutes.appLinkSend.req.safeParse(await c.req.json().catch(() => null))
      if (!body.success) return c.json({ error: 'bad_request' }, 400)
      const l = linkOf(c, body.data.id)
      if (!l) return c.json({ error: 'not_found' }, 404)
      const { n, frames, close } = body.data
      if (n > l.taken + 1) {
        drop(linksOf(c.get('services')), l)
        return c.json({ error: 'out_of_order' }, 409)
      }
      if (n === l.taken + 1) {
        l.taken = n
        for (const text of frames) if (!l.closed) l.handle.onMessage(text)
        if (close) drop(linksOf(c.get('services')), l, 1000)
      }
      return c.body(null, 204)
    },
  )

  r.post('/api/link/poll', guard, requireCsrf, async (c) => {
    const signal = c.req.raw.signal
    const body = protocolRoutes.appLinkPoll.req.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'bad_request' }, 400)
    const l = linkOf(c, body.data.id)
    if (!l) return c.json({ error: 'not_found' }, 404)
    const answer = await next(linksOf(c.get('services')), l, body.data.n, signal)
    return answer ? c.json(answer, 200, noStore) : c.json({ error: 'gone' }, 409)
  })
  return r
}
