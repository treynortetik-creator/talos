// An app socket from first byte to close: the hello handshake, the size and rate limits, one frame at a time, and the
// checks every frame passes before a handler sees it (session alive, device pinned, "last used" noted).
// Handlers of the Hub class (hub.ts), which forwards to them. The frame-by-frame work is in hub-app-frames.ts.
import {
  appMeetsMin,
  CARD_CODE_FEATURE,
  CATCHUP_SNAPSHOT_FEATURE,
  type Frame,
  type FrameOf,
  MAX_FRAME_BYTES,
  MAX_FRAME_BYTES_UNAUTH,
  MESSAGE_FILES_FEATURE,
  newUlid,
  parseFrameText,
  QUIET_LINES_FEATURE,
  REPLY_PARTIAL_FEATURE,
  REPLY_PIECES_FEATURE,
  SECRET_CARD_FEATURE,
  SESSION_LISTS_HELD_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  THREAD_SLEEP_FEATURE,
  WIDE_FEATURES_FEATURE,
  WS_CLOSE,
} from '@talos-app/protocol'
import {
  noteDeviceUse,
  type Session,
  sessionActive,
  sessionDeviceId,
  sessionEndReason,
  sessionPinned,
} from '../auth/contract.ts'
import type { AppRouter } from './apps.ts'
import type { BrowserRouter } from './browser.ts'
import type { EphemeralRouter } from './ephemeral.ts'
import { errName, type HubTimers } from './hub-helpers.ts'
import { appReader } from './hub-ready.ts'
import type { AppConn, Conn, FrameRejected, HubDeps } from './hub-types.ts'
import {
  BURST,
  HANDLERS_RUN_BEFORE_ACK,
  HANDSHAKE_MS,
  LEGACY_PING_MS,
  PAIRING_IN,
  pingMsForPlatform,
  QUEUE_CAP,
  RATE_PER_S,
  SHOWS_A_PERSON,
} from './hub-types.ts'
import type { TermRouter } from './term.ts'
import { mkFrame } from './util.ts'

/** What the app-socket handlers use of Hub, and nothing else. Hub builds it in its constructor. */
export type AppConnCtx = {
  d: HubDeps
  apps: Map<string, AppConn>
  ephemeral: EphemeralRouter
  term: TermRouter
  browser: BrowserRouter
  appRouter: AppRouter
  isStopped(): boolean
  timers: HubTimers
  sendApp(a: AppConn, frame: Record<string, unknown>): void
  appError(a: AppConn, code: string, message: string, ref?: unknown): void
  refreshPairing(a: AppConn): boolean
  checkThreadLimit(): void
  ready(forApp: boolean, readerFeatures?: readonly string[], pingMs?: number): Record<string, unknown>
  sendCatchup(a: AppConn, since: number): void
  onAppFrameBuiltin(a: AppConn, frame: Frame, raw: Record<string, unknown>): Promise<void>
  runAppHandlers(
    a: AppConn,
    frame: Frame,
    raw: Record<string, unknown>,
    strict?: boolean,
  ): Promise<boolean | FrameRejected | 'skipped'>
}

function sendReady(ctx: AppConnCtx, a: AppConn): void {
  const { wentBack } = ctx.d.store
  const ready = ctx.ready(!a.limited, appReader(a), a.pingMs)
  if (a.limited) {
    ctx.sendApp(a, ready)
    return
  }
  let since = wentBack.catchupFrom(a.helloSeq)
  // a number from a time this database no longer holds counts as one above every row: the phone starts over from what is here
  const ahead = since === a.helloSeq && wentBack.phoneIsAhead(since, a.helloRun)
  if (ahead) since = Number.MAX_SAFE_INTEGER
  // left out until the reset, so a link that drops in between leaves the phone with the run its number is from
  ctx.sendApp(a, ahead ? ready : { ...ready, seq_run: wentBack.run })
  if (a.legacyThreads) ctx.checkThreadLimit()
  const lists = ctx.ephemeral.threadLists
  if (lists.mainTools) a.conn.send(lists.mainTools)
  try {
    if (a.helloSeq > 0) ctx.sendCatchup(a, since)
  } finally {
    // after the missed messages, which would wait behind them (about 30 KB for each thread), and also when those cannot be read
    if (a.threadCommands) for (const text of lists.texts()) a.conn.send(text, true)
  }
}

export const appConnFrames = {
  attachApp(
    this: AppConnCtx,
    conn: Conn,
    args: { session: Session | null; ip: string },
  ): { onMessage(text: string): void; onClose(): void } {
    const now = this.d.clock.now()
    const a: AppConn = {
      id: `a_${newUlid().slice(-10)}`,
      conn,
      ip: args.ip,
      session: args.session,
      deviceId: null,
      authed: false,
      // a phone pings rarely: a 5 s beat would keep its radio awake, so it checks the link at once when the app comes to the front
      pingMs: LEGACY_PING_MS,
      pingedAt: now,
      visible: false,
      activeAt: 0,
      lastInbound: now,
      queue: [],
      draining: false,
      tokens: BURST,
      refilledAt: now,
      handshake: null,
      limited: false,
      helloSeq: 0,
      wideFeatures: false,
      quietLines: false,
      threadSleep: false,
      cardCode: false,
      threadCommands: false,
      listsHeld: false,
      replyPartial: false,
      replyPieces: false,
      open: [],
      secretCard: false,
      messageFiles: false,
      catchupSnapshot: false,
    }
    this.apps.set(a.id, a)
    a.handshake = this.timers.later(() => {
      if (!a.authed) conn.close(WS_CLOSE.HANDSHAKE_TIMEOUT)
    }, HANDSHAKE_MS)
    return {
      onMessage: (text) => appConnFrames.onAppMessage.call(this, a, text),
      onClose: () => {
        this.timers.cancel(a.handshake)
        this.apps.delete(a.id)
        if (a.legacyThreads) this.checkThreadLimit()
        this.ephemeral.dropSocket(a.id)
        this.term.dropSocket(a.id)
        this.browser.dropSocket(a.id)
        this.appRouter.dropSocket(a.id)
        this.ephemeral.replyOpen.tell(this.apps)
      },
    }
  },

  onAppMessage(this: AppConnCtx, a: AppConn, text: string): void {
    a.lastInbound = this.d.clock.now()
    const limit = a.authed ? MAX_FRAME_BYTES : MAX_FRAME_BYTES_UNAUTH
    if (Buffer.byteLength(text) > limit) return void a.conn.close(WS_CLOSE.FRAME_TOO_LARGE)
    if (a.queue.length >= QUEUE_CAP) return void a.conn.close(WS_CLOSE.RATE_LIMITED)
    a.queue.push(text)
    if (!a.draining) void appConnFrames.drainApp.call(this, a)
  },

  /** One frame at a time, in order; a token bucket (30/s, burst 60) delays the rest instead of dropping them. */
  async drainApp(this: AppConnCtx, a: AppConn): Promise<void> {
    a.draining = true
    try {
      while (a.queue.length > 0 && !this.isStopped()) {
        await appConnFrames.takeToken.call(this, a)
        const text = a.queue.shift() as string
        try {
          await appConnFrames.handleAppText.call(this, a, text)
        } catch (e) {
          this.d.log.error({ err: errName(e), socket: a.id }, 'app frame handler failed')
          this.sendApp(a, mkFrame(this.d.clock, 'error', { code: 'internal', message: 'internal error' }))
        }
      }
    } finally {
      a.draining = false
    }
  },

  async takeToken(this: AppConnCtx, a: AppConn): Promise<void> {
    for (;;) {
      const now = this.d.clock.now()
      a.tokens = Math.min(BURST, a.tokens + (Math.max(0, now - a.refilledAt) / 1000) * RATE_PER_S) // a clock step back adds nothing, it never drains
      a.refilledAt = now
      if (a.tokens >= 1) {
        a.tokens -= 1
        return
      }
      await new Promise<void>((r) => this.timers.later(r, Math.ceil(1000 / RATE_PER_S)))
      if (this.isStopped()) return
    }
  },

  async handleAppText(this: AppConnCtx, a: AppConn, text: string): Promise<void> {
    const parsed = parseFrameText(text, { authenticated: a.authed, direction: 'app_to_relay' })
    if (!parsed.ok) {
      const rawId = (parsed.raw as { id?: unknown } | undefined)?.id
      if (!a.authed)
        return void a.conn.close(parsed.code === 'too_large' ? WS_CLOSE.FRAME_TOO_LARGE : WS_CLOSE.BAD_FRAME)
      return this.appError(a, parsed.code, parsed.message, rawId)
    }
    const raw = parsed.raw as Record<string, unknown>
    const frame = parsed.frame
    if (!a.authed) {
      if (frame.type !== 'hello' || frame.role !== 'app') return void a.conn.close(WS_CLOSE.UNAUTHORIZED)
      return appConnFrames.appHello.call(this, a, frame)
    }
    if (!sessionActive(a.session))
      return void a.conn.close(WS_CLOSE.UNAUTHORIZED, sessionEndReason(a.session) ?? undefined)
    if (!a.limited && !sessionPinned(a.session)) {
      a.limited = true
      if (a.legacyThreads) this.checkThreadLimit()
    }
    if (!this.refreshPairing(a)) return
    if (a.limited && !PAIRING_IN.has(frame.type)) {
      return this.appError(a, 'device_not_pinned', 'this device is not pinned by your Mac yet', raw.id)
    }
    // "Last used" in Settings > Devices is for spotting a forgotten device, so only a frame that shows a person counts. A
    // ping, a pong, a hidden report and the relay's own session checks do not: a tab left open overnight is not in use.
    if (SHOWS_A_PERSON.has(frame.type) && (frame.type !== 'visibility' || frame.state === 'visible'))
      noteDeviceUse(a.session?.deviceId ?? null)
    // The browser's inputs and credits are paced by the browser router's own limit (60 a second a socket), so they give back the
    // token this bucket took: it would otherwise hold back a picture's credit behind the inputs
    if (frame.type === 'browser.input' || frame.type === 'browser.ack') a.tokens = Math.min(BURST, a.tokens + 1)
    await this.onAppFrameBuiltin(a, frame, raw)
    if (!HANDLERS_RUN_BEFORE_ACK.has(frame.type)) await this.runAppHandlers(a, frame, raw)
  },

  /**
   * A limited socket is re-judged: device/verify attaches the device to the session row after the socket took its copy, so the
   * copy is updated first (every device-binding check reads it) and a hello that named another device is closed. Only then can
   * the Mac's pin hand over the real `ready` and what the socket missed. False when the socket was closed here.
   * Cost: fanOut asks this per frame, so a limited socket with no device yet does one extra indexed SQLite read (its session row)
   * for every frame sent to the apps, until it is paired or closed. A socket that is not limited does none.
   */
  refreshPairing(this: AppConnCtx, a: AppConn): boolean {
    if (!a.limited) return true
    if (a.session && !a.session.deviceId) {
      const attached = sessionDeviceId(a.session)
      if (attached && a.deviceId !== attached) {
        a.conn.close(WS_CLOSE.UNAUTHORIZED, 'device_changed')
        this.apps.delete(a.id)
        if (a.legacyThreads) this.checkThreadLimit()
        return false
      }
      if (attached) a.session = { ...a.session, deviceId: attached }
    }
    if (!sessionPinned(a.session)) return true
    a.limited = false
    sendReady(this, a)
    this.ephemeral.replyOpen.tell(this.apps, a.visible)
    return true
  },

  appHello(this: AppConnCtx, a: AppConn, frame: FrameOf<'hello'> & { role: 'app' }): void {
    // A tab that still holds a device key the owner has since replaced. Its reason lets the app keep the queue in the shared
    // storage (which belongs to the newer key); an app that does not know the reason treats it like no reason at all.
    if (a.session?.deviceId && a.session.deviceId !== frame.device_id)
      return void a.conn.close(WS_CLOSE.UNAUTHORIZED, 'device_changed')
    // a sign-out between the upgrade and this hello: revalidateApps skips a socket that has not said hello
    if (!sessionActive(a.session))
      return void a.conn.close(WS_CLOSE.UNAUTHORIZED, sessionEndReason(a.session) ?? undefined)
    a.authed = true
    a.pingMs = pingMsForPlatform(frame.client.platform, frame.client.features)
    a.pingedAt = this.d.clock.now()
    a.deviceId = frame.device_id
    a.visible = frame.visible
    a.activeAt = this.d.clock.now()
    this.timers.cancel(a.handshake)
    a.helloSeq = frame.last_seq
    a.helloRun = frame.seq_run
    a.limited = !sessionPinned(a.session)
    a.wideFeatures = frame.client.features?.includes(WIDE_FEATURES_FEATURE) === true
    a.quietLines = frame.client.features?.includes(QUIET_LINES_FEATURE) === true
    a.threadSleep = frame.client.features?.includes(THREAD_SLEEP_FEATURE) === true
    // A commit hash or the 0.0.0 placeholder gives no age. A later feature proves those readers can take long lists.
    const version = /^v?(\d+\.\d+\.\d+)(?:[-+]|$)/.exec(frame.client.version)?.[1]
    if (version && version !== '0.0.0') a.legacyThreads = !appMeetsMin(version, { min_app: '0.1.36' })
    else if (a.threadSleep) a.legacyThreads = false
    a.cardCode = frame.client.features?.includes(CARD_CODE_FEATURE) === true
    a.threadCommands = frame.client.features?.includes(SESSION_THREAD_COMMANDS_FEATURE) === true
    a.listsHeld = frame.client.features?.includes(SESSION_LISTS_HELD_FEATURE) === true
    a.replyPartial = frame.client.features?.includes(REPLY_PARTIAL_FEATURE) === true
    a.replyPieces = frame.client.features?.includes(REPLY_PIECES_FEATURE) === true
    a.open = frame.open ?? []
    a.secretCard = frame.client.features?.includes(SECRET_CARD_FEATURE) === true
    a.messageFiles = frame.client.features?.includes(MESSAGE_FILES_FEATURE) === true
    a.catchupSnapshot = frame.client.features?.includes(CATCHUP_SNAPSHOT_FEATURE) === true
    sendReady(this, a)
    this.ephemeral.replyOpen.tell(this.apps, a.visible && !a.limited)
  },
}

/**
 * How many signed-in, pinned app connections read the bridge's whole features list (their hello listed
 * WIDE_FEATURES_FEATURE) and how many get the first FEATURES_MAX_V1 only: counts for /api/status, no identifiers.
 */
export function appWidthOf(apps: ReadonlyMap<string, AppConn>): { wide: number; narrow: number } {
  const on = [...apps.values()].filter((a) => a.authed && !a.limited)
  const wide = on.filter((a) => a.wideFeatures).length
  return { wide, narrow: on.length - wide }
}
