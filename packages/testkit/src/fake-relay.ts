// FakeRelay: an in-process stand-in for the relay. A real ws server that speaks the protocol well enough for the
// bridge and the web app to be built against it, and strict enough that a client which passes against it also passes
// against a relay that follows the spec:
//   /bridge  challenge -> hello -> ready. Ed25519 signature AND key_id ALWAYS checked (`relay.bridgeKey`; `bridgeAuth: 'off'`).
//   /ws      hello (app) -> ready; message -> bridge, reply/card.* -> apps, assigns seq, acks; optional `appAuth`/`origin` checks.
//   HTTP     the bridge-signed routes (/bridge/post, /bridge/media/:id) under the real signature scheme, and /api/media.
// Step-up: none since 2026-11-14. `mintStepup(purpose)` still hands out a token for tests that model an older app; it is never checked.
// Two-stage ack: a bridge-bound consumable frame stays in the replay buffer until the bridge acks it with stage
// 'consumed'. On every bridge `hello` the relay re-sends all unconsumed frames in `relay.seq` order (delivered or not),
// so a crash never reorders messages; `replay.request` is an optional hint that re-sends the named ids in the same order.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type AgentConfigT,
  AgentRecoverAction,
  type BridgeKeyPair,
  b64urlDecode,
  bridgeKeyId,
  type CardT,
  checkConfigPatch,
  type Frame,
  type FrameType,
  generateBridgeKey,
  MacUpdateAction,
  type MessageT,
  newChallengeNonce,
  newUlid,
  parseFrameText,
  RECOVER_NEEDS_MAC_TEXT,
  V2_READ_RESPONSE_FOR,
  verifyChallenge,
  WS_CLOSE,
} from '@talos-app/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import { FakeBrowserViews } from './fake-relay-browser.ts'
import { bridgeFrameRefusal, CARD_CLOSED_ON_MAC, cardProblem, RelayCards } from './fake-relay-cards.ts'
import { RelayHttp } from './fake-relay-http.ts'
import { FakePeers } from './fake-relay-peers.ts'
import {
  appReadyFeatures,
  appReadyState,
  BRIDGE_DURABLE,
  BRIDGE_STORED,
  BRIDGE_TO_APPS,
  type BufferEntry,
  bridgeReadyFeatures,
  CATCHUP_PAGE,
  CONSUMABLE,
  DEVICE_CHECKED,
  type FakeRelayOptions,
  NOT_LIVE,
  OWNER_FRAMES,
  PAIRING_IN,
  PAIRING_OUT,
  type RelayDirection,
  refusesSecretRead,
  SCHEDULE_OWNER,
  TEST_DEVICE_HEADER,
  TEST_UNPINNED_HEADER,
  V2_READ,
} from './fake-relay-shared.ts'
import { loadExampleConfig } from './fixtures.ts'
import { completeFrame, mkFrame, now } from './frame-utils.ts'
import { type ExpectOptions, Recorder } from './recorder.ts'

export type { FakeRelayOptions, HttpRecord, RelayDirection } from './fake-relay-shared.ts'
export { TEST_DEVICE_HEADER, TEST_UNPINNED_HEADER } from './fake-relay-shared.ts'

export class FakeRelay {
  readonly rec = new Recorder<RelayDirection>()
  /** Every HTTP request the relay answered, with its status. */
  get http() {
    return this.httpRoutes.records
  }
  get media() {
    return this.httpRoutes.media
  }
  /** Org pages published over /bridge/pages, and a refusal a test can set (null = store). */
  get pages() {
    return this.httpRoutes.pages
  }
  refusePages(r: { status: number; body: unknown } | null) {
    this.httpRoutes.pageRefusal = r
  }
  /** Replay buffer for bridge-bound frames, by frame id, in relay.seq order. */
  readonly buffer = new Map<string, BufferEntry>()
  readonly stored: Array<Record<string, unknown>> = []
  readonly host: string
  seq = 0
  config: AgentConfigT
  /** The last synced config as the bridge sent it; `ready` carries it, as the real relay's does. */
  private sentConfig: AgentConfigT | null = null
  /** The key pair the relay trusts for the bridge. Pass it to FakeBridge / the bridge under test. */
  bridgeKey!: BridgeKeyPair
  private server!: Server
  private appWss = new WebSocketServer({ noServer: true })
  private bridgeWss = new WebSocketServer({ noServer: true })
  private apps = new Set<WebSocket>()
  private bridge: WebSocket | null = null
  private refSockets = new Map<string, WebSocket>()
  private seenClientMsg = new Map<string, number>()
  private seenOwnerIds = new Map<string, number>()
  /** Bridge durable frame ids already stored, with the seq they got (hub.ts `bf:`): a re-sent frame is acked again, never applied twice. */
  private seenBridgeIds = new Map<string, number>()
  private sockets = new Set<WebSocket>()
  /** Cards this relay carried, with the relay's own rules about them. */
  private cards: RelayCards
  private httpRoutes: RelayHttp
  /** The peer inboxes (linked agents): setup routes and /hook/peer/:connId. */
  readonly peers: FakePeers
  /** Pairing-only app sockets: the device is not pinned yet (hub.ts `limited`). */
  private appHello = new WeakMap<WebSocket, readonly string[]>()
  private limited = new Set<WebSocket>()
  /** Per app socket: the device the session belongs to (X-Test-Device) and whether the Mac must pin it first (X-Test-Unpinned). */
  private sessions = new WeakMap<
    WebSocket,
    { device?: string; needsPin: boolean; helloDevice?: string; helloSeq: number }
  >()
  /** Devices the Mac has pinned since the relay started. */
  private pinned = new Set<string>()
  /** card.resolve frame id -> card id, so the Mac's refusal of it puts the card back to pending. */
  private resolveRefs = new Map<string, string>()
  private scheduleSeen = new Set<string>()
  private scheduleRefs = new Map<string, WebSocket>() // owner schedule frame id -> sending socket (acks, errors)
  private scheduleReqs = new Map<string, WebSocket>() // request_id -> asking socket (snapshot, detail)
  private readReqs = new Map<string, { ws: WebSocket; want: string; frameId: string }>() // v2 reads: request_id -> asker, answer type
  private readRefs = new Map<string, WebSocket>()
  private historyAskers = new Map<string, WebSocket>() // history page asker by request_id; the Mac's answer goes to it alone
  private appReqs = new Map<string, WebSocket>() // MCP apps: request_id -> asker; `app.response` goes only there, never stored
  private termViews = new Map<string, WebSocket>() // terminal views: term_id -> the one app socket it is bound to
  private browser: FakeBrowserViews // the browser views (core/browser.ts): never stored or replayed
  bridgeFeatures: string[] = [] // what the Mac's hello listed
  private superseded = false // a replaced bridge was seen alive and no hello has found the slot empty since
  private lastAgents: Record<string, unknown> | undefined // the last session.agents snapshot, in `ready.session_agents`
  private opts: FakeRelayOptions
  private port = 0

  constructor(opts: FakeRelayOptions = {}) {
    this.opts = opts
    this.host = opts.host ?? 'relay.example.com'
    this.config = opts.agentConfig ?? loadExampleConfig('default')
    this.browser = new FakeBrowserViews(this, opts)
    this.cards = new RelayCards(() => (this.opts.now ?? Date.now)())
    this.peers = new FakePeers({
      now: () => (this.opts.now ?? Date.now)(),
      origin: () => this.httpUrl,
      toBridge: (f) => this.sendToBridge(f),
      recallQueued: (drop) => {
        for (const [id, e] of this.buffer) if (!e.delivered && drop(e.frame)) this.buffer.delete(id)
      },
    })
    this.httpRoutes = new RelayHttp({
      peers: this.peers,
      opts,
      bridgeKey: () => this.bridgeKey,
      rec: this.rec,
      alreadyStored: (frame) => this.alreadyStored(frame),
      acceptBridgePost: (frame, raw, ack) => this.forwardBridgeFrame(null, frame, raw, ack),
    })
  }
  // ---- lifecycle -----------------------------------------------------------------------------------------------

  async start(port = 0): Promise<this> {
    this.bridgeKey = await generateBridgeKey()
    this.server = createServer((req, res) => void this.httpRoutes.handle(req, res))
    this.server.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '').split('?')[0]
      const wss = path === '/ws' ? this.appWss : path === '/bridge' ? this.bridgeWss : null
      if (!wss) return void socket.destroy()
      if (path === '/ws') {
        const refuse = (status: number, text: string) => {
          socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
          socket.destroy()
        }
        if (this.opts.origin && req.headers.origin !== this.opts.origin) return refuse(403, 'Forbidden')
        const a = this.opts.appAuth
        if (a && req.headers[a.header.toLowerCase()] !== a.value) return refuse(401, 'Unauthorized')
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws)
        ws.on('close', () => this.sockets.delete(ws))
        if (path === '/ws' && this.holdApps) {
          this.heldOff++
          return void ws.close(1013, 'try again later') // up, but not taking owners right now
        }
        if (path === '/ws') {
          const device = req.headers[TEST_DEVICE_HEADER]
          this.sessions.set(ws, {
            ...(typeof device === 'string' ? { device } : {}),
            needsPin: req.headers[TEST_UNPINNED_HEADER] !== undefined,
            helloSeq: 0,
          })
          this.onAppSocket(ws)
        } else this.onBridgeSocket(ws)
      })
    })
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r))
    this.port = (this.server.address() as AddressInfo).port
    return this
  }

  async stop(): Promise<void> {
    this.browser.stop()
    for (const s of this.sockets) s.terminate()
    this.appWss.close()
    this.bridgeWss.close()
    const closed = new Promise<void>((r) => this.server.close(() => r()))
    this.server.closeAllConnections?.()
    await Promise.race([closed, new Promise<void>((r) => setTimeout(r, 250))])
  }

  get httpUrl() {
    return `http://127.0.0.1:${this.port}`
  }
  /** Base for FakeApp / FakeBridge: they append /ws or /bridge. */
  get wsBase() {
    return `ws://127.0.0.1:${this.port}`
  }
  get bridgeConnected() {
    return this.bridge?.readyState === WebSocket.OPEN
  }
  get appCount() {
    return this.apps.size
  }

  // ---- test API ------------------------------------------------------------------------------------------------

  get frames() {
    return this.rec.frames
  }
  expectFrame<T extends FrameType>(
    type: T,
    predicate?: (f: Extract<Frame, { type: T }>) => boolean,
    opts?: ExpectOptions & { direction?: RelayDirection },
  ) {
    return this.rec.expectFrame(type, predicate, opts)
  }
  expectNoFrame<T extends FrameType>(type: T, predicate?: (f: Extract<Frame, { type: T }>) => boolean, ms?: number) {
    return this.rec.expectNoFrame(type, predicate, ms)
  }

  /** A token like an older app's step-up token: accepted and never checked (no step-up since 2026-11-14). */
  mintStepup(_purpose: string): string {
    return `st_${newUlid()}`
  }

  /** Sends a frame to every connected app. Fills in envelope fields. */
  sendToApps(frame: Record<string, unknown>) {
    const f = completeFrame(frame)
    // A card the test hands to the apps is a card this relay carried, so a later resolve of it is a known card.
    if (f.type === 'card.create') this.cards.put(f.card as CardT)
    this.rec.record('to_app', f, JSON.stringify(f))
    for (const ws of this.receivers(String(f.type))) ws.send(JSON.stringify(f))
    return f
  }

  /** The Mac pinned this device: a pairing-only socket of it gets its real `ready` at the relay's next look (hub.ts refreshPairing). */
  pinDevice(deviceId: string) {
    this.pinned.add(deviceId)
  }

  /**
   * Sends a frame to the bridge. Durable ones get a `relay.seq` and are buffered first, so they survive a bridge that
   * is offline or that crashed before consuming them.
   */
  sendToBridge(frame: Record<string, unknown>, opts: { durable?: boolean } = {}) {
    let f = completeFrame(frame)
    const durable = opts.durable ?? BRIDGE_DURABLE.has(String(f.type))
    if (durable) {
      if (!f.relay) f = this.stamp(f)
      this.buffer.set(String(f.id), { frame: f, delivered: false, consumed: false })
    }
    this.deliverToBridge(f)
    return f
  }

  buffered(filter: (e: BufferEntry) => boolean = () => true) {
    return [...this.buffer.values()].filter(filter)
  }

  /** Closes the bridge socket with a code (default 4409, "superseded"). */
  kickBridge(code: number = WS_CLOSE.SUPERSEDED) {
    this.bridge?.close(code)
  }
  /**
   * While true the relay still takes in what the bridge sends (it stores and echoes as usual) but nothing reaches the
   * bridge: no pong, no ack, no replay. The socket stays open, like a link that died without a close frame (sleep, a
   * network change). `blackHoled` counts what was swallowed.
   */
  blackHole = false
  blackHoled = 0
  /** While true, a new app connection is closed at once with 1013 (try again later) before any hello: the app is held off until it is set back. */
  holdApps = false
  /** How many app connections `holdApps` has turned away. */
  heldOff = 0
  /** While true, acks to apps are recorded in `frames` but never sent: the relay stored the frame, the link died first. */
  swallowAcks = false
  /** Once set, every `ready` to the bridge says so: this relay lost its data, or an earlier copy was put back. */
  wentBack?: { from_seq: number; to_seq: number }
  /** While set, an `inbox.update` from an app is answered with this error code and is neither stored nor passed on. */
  inboxError: string | null = null
  /**
   * While true, the relay's answer to an app's `inbox.update` (its ack, or the `inboxError` refusal) is not sent yet:
   * it is on its way. `releaseInboxAnswers()` sends each one on the socket it came in on, while that socket is still
   * open; `dropInboxAnswerSockets()` closes those sockets from the relay's side with the answers never sent. The whole
   * handling waits, not only the answer: a change is stored, and ack-or-refusal is chosen from `inboxError`, at release.
   * A dropped one was never handled by the relay at all.
   */
  holdInboxAnswers = false
  private heldInboxAnswers: Array<{ ws: WebSocket; answer: () => void }> = []
  /** How many app sockets are open on the relay's side. */
  get appSocketCount() {
    return this.appWss.clients.size
  }
  /** How many inbox answers are held. */
  get heldInboxAnswerCount() {
    return this.heldInboxAnswers.length
  }
  releaseInboxAnswers() {
    this.holdInboxAnswers = false
    for (const h of this.heldInboxAnswers.splice(0)) if (h.ws.readyState === WebSocket.OPEN) h.answer()
  }
  dropInboxAnswerSockets() {
    this.holdInboxAnswers = false
    for (const h of this.heldInboxAnswers.splice(0)) h.ws.terminate()
  }
  /** The real relay forgets its seen ids after 8 days: this is that, without waiting. */
  forgetSeen() {
    this.seenClientMsg.clear()
    this.seenOwnerIds.clear()
  }
  /** Closes every app socket with a code and a reason, as the real relay does for a session that ended (4401). */
  closeApps(code: number, reason = '') {
    for (const c of this.appWss.clients) c.close(code, reason)
  }
  /** Simulates every app connection dropping without a close handshake. */
  dropApps() {
    for (const c of this.appWss.clients) c.terminate()
  }
  /** Simulates a dropped connection without a close handshake. */
  dropBridge() {
    this.bridge?.terminate()
  }

  // ---- internals -----------------------------------------------------------------------------------------------

  private deliverToBridge(f: Record<string, unknown>) {
    if (this.blackHole) {
      this.blackHoled++
      return
    }
    this.rec.record('to_bridge', f, JSON.stringify(f))
    if (this.bridgeConnected) this.bridge?.send(JSON.stringify(f))
  }

  private stamp(f: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const seq = ++this.seq
    const out = { ...f, relay: { seq, received_at: now() }, ...extra }
    this.stored.push(out)
    return out
  }

  sendTo(ws: WebSocket, dir: RelayDirection, f: Record<string, unknown>) {
    if (this.blackHole && dir === 'to_bridge') {
      this.blackHoled++
      return
    }
    this.rec.record(dir, f, JSON.stringify(f))
    if (this.swallowAcks && dir === 'to_app' && f.type === 'ack') return // stored, but the answer never reaches the app
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(f))
  }

  private error(ws: WebSocket, dir: RelayDirection, code: string, message: string, ref?: unknown) {
    this.sendTo(ws, dir, mkFrame('error', { ...(typeof ref === 'string' ? { ref } : {}), code, message }))
  }

  private ready(extra: Record<string, unknown>) {
    return mkFrame('ready', {
      session_id: `sess_${newUlid().slice(-8)}`,
      policy: { max_frame_bytes: 262144, ping_ms: 25000 },
      server_seq: this.seq,
      presence: this.presence(),
      ...extra,
    })
  }

  private presence() {
    return {
      bridge_online: this.bridgeConnected,
      last_seen: now(),
      queue_depth: 0,
      ...(this.bridgeConnected && this.bridgeFeatures.length ? { features: this.bridgeFeatures } : {}),
      ...(this.superseded ? { superseded: true } : {}),
    }
  }

  private broadcastPresence() {
    this.sendToApps(mkFrame('presence', this.presence()))
  }

  // ---- bridge socket -------------------------------------------------------------------------------------------

  private onBridgeSocket(ws: WebSocket) {
    const nonce = newChallengeNonce()
    const serverTime = Math.floor(Date.now() / 1000)
    this.sendTo(
      ws,
      'to_bridge',
      mkFrame('challenge', { nonce, server_time: serverTime, relay_host: this.host, protocol: 1 }),
    )
    let authed = false
    const timer = setTimeout(() => !authed && ws.close(WS_CLOSE.HANDSHAKE_TIMEOUT), this.opts.helloTimeoutMs ?? 10_000)
    ws.on('close', () => {
      clearTimeout(timer)
      if (this.bridge === ws) {
        this.bridge = null
        this.browser.bridgeGone()
        this.broadcastPresence()
      }
    })
    ws.on('message', (data) => {
      void (async () => {
        const text = data.toString()
        const parsed = parseFrameText(text, { authenticated: authed, direction: 'bridge_to_relay' })
        if (!parsed.ok) {
          // the real hub closes the socket on any oversized bridge frame, authenticated or not (core/hub.ts)
          if (parsed.code === 'too_large') return void ws.close(WS_CLOSE.FRAME_TOO_LARGE)
          if (!authed) return void ws.close(WS_CLOSE.UNAUTHORIZED)
          this.error(
            ws,
            'to_bridge',
            parsed.code,
            parsed.message,
            (parsed.raw as Record<string, unknown> | undefined)?.id,
          )
          return
        }
        const raw = parsed.raw as Record<string, unknown>
        this.rec.record('from_bridge', raw, text)
        const frame = parsed.frame
        if (!authed) {
          if (frame.type !== 'hello' || frame.role !== 'bridge') return void ws.close(WS_CLOSE.UNAUTHORIZED)
          if (this.opts.bridgeAuth !== 'off') {
            const keyIdOk = frame.key_id === bridgeKeyId(b64urlDecode(this.bridgeKey.publicKeyB64))
            const sigOk = await verifyChallenge(
              this.bridgeKey.publicKeyB64,
              { nonce, relay_host: this.host, server_time: serverTime },
              frame.sig,
            )
            if (!keyIdOk || !sigOk) return void ws.close(WS_CLOSE.UNAUTHORIZED)
          }
          // a standby hello never replaces the bridge that is connected: it is turned away the way a replaced one is
          const live =
            this.bridge && this.bridge !== ws && this.bridge.readyState === WebSocket.OPEN ? this.bridge : null
          if (frame.standby && live) {
            if (!this.superseded) {
              this.superseded = true
              this.broadcastPresence()
            }
            return void ws.close(WS_CLOSE.SUPERSEDED)
          }
          authed = true
          clearTimeout(timer)
          this.bridgeFeatures = frame.client.features ?? []
          live?.close(WS_CLOSE.SUPERSEDED)
          if (live) this.browser.bridgeGone()
          if (!live) this.superseded = false
          this.bridge = ws
          this.sendTo(
            ws,
            'to_bridge',
            this.ready({
              features: bridgeReadyFeatures(this.opts, this.bridgeFeatures),
              ...(this.wentBack ? { went_back: this.wentBack } : {}),
            }),
          )
          this.broadcastPresence()
          // Re-send everything the bridge has not consumed, in relay.seq order (Map keeps insertion order). Receivers
          // dedupe on id at the moment they notify.
          for (const e of this.buffer.values()) {
            if (!e.consumed && (CONSUMABLE.has(String(e.frame.type)) || !e.delivered)) this.deliverToBridge(e.frame)
          }
          return
        }
        this.onBridgeFrame(ws, frame, raw)
      })()
    })
  }

  private onBridgeFrame(ws: WebSocket, frame: Frame, raw: Record<string, unknown>) {
    if (frame.type.startsWith('browser.')) return this.browser.fromMac(frame, raw)
    switch (frame.type) {
      case 'ping':
        return this.sendTo(ws, 'to_bridge', mkFrame('pong', { nonce: frame.nonce }))
      case 'ack': {
        const sched = this.scheduleRefs.get(frame.ref)
        if (sched) return this.sendTo(sched, 'to_app', raw)
        const e = this.buffer.get(frame.ref)
        if (!e) return
        if (frame.stage === 'consumed') {
          this.buffer.delete(frame.ref)
        } else {
          e.delivered = true
          if (!CONSUMABLE.has(String(e.frame.type))) this.buffer.delete(frame.ref)
        }
        return
      }
      case 'replay.request': {
        const wanted = new Set(frame.ids)
        for (const e of this.buffer.values()) {
          if (wanted.has(String(e.frame.id)) && !e.consumed) this.deliverToBridge(e.frame)
        }
        return
      }
      case 'search.results':
      case 'memory.listing':
      case 'memory.graph_result':
      case 'memory.file':
      case 'memory.results':
      case 'speak.result':
      case 'fs.listing':
      case 'files.listing':
      case 'files.file':
      case 'bug.context_result':
      case 'agents_md.file':
      case 'files.put_result':
      case 'files.folder_result':
      case 'voice.local_result':
      case 'secret.result':
      case 'secret.keys_result':
      case 'files.sent_list':
      case 'nyx.read_result':
      case 'agent.signin_result':
      case 'mcp_added.result':
      case 'waiting.result':
      case 'widget.result':
      case 'readiness.response':
      case 'mcp_sign_in_started':
      case 'mcp_sign_in_completed':
      case 'thread.trace.response': {
        const p = this.readReqs.get(frame.request_id)
        if (!p || p.want !== frame.type) return // unknown, expired or the wrong answer type: dropped
        this.readReqs.delete(frame.request_id)
        return this.sendTo(p.ws, 'to_app', raw)
      }
      case 'health.beat':
        return
      case 'error': {
        if (frame.ref && this.browser.onError(frame.ref, raw)) return
        // The Mac refused a card.resolve before acting on it: the card is pending again, or expired if it lapsed, and the
        // apps are told (hub.ts rollbackRejectedResolve).
        const resolved = frame.ref ? this.resolveRefs.get(frame.ref) : undefined
        if (resolved && !CARD_CLOSED_ON_MAC.includes(frame.code)) {
          const update = this.cards.rollbackRejected(resolved, 'resolve_rejected')
          if (update) this.fanOutStamped(mkFrame('card.update', update))
        }
        // The real relay stores it as a system message when the socket is gone; the fake just drops it.
        const sock = frame.ref
          ? (this.refSockets.get(frame.ref) ?? this.scheduleRefs.get(frame.ref) ?? this.readRefs.get(frame.ref))
          : undefined
        if (sock) this.sendTo(sock, 'to_app', raw)
        return
      }
      case 'schedules.snapshot':
      case 'heartbeat.test_result':
      case 'schedule.detail': {
        const sock = this.scheduleReqs.get(frame.request_id)
        if (!sock) return // unknown or expired request id: dropped
        this.scheduleReqs.delete(frame.request_id)
        return this.sendTo(sock, 'to_app', raw)
      }
      case 'schedule.status':
        for (const a of this.receivers('schedule.status')) this.sendTo(a, 'to_app', raw)
        return
      case 'term.opened':
      case 'term.key':
      case 'term.out':
      case 'term.input_ack':
      case 'term.closed': {
        const sock = this.termViews.get(frame.term_id)
        if (!sock) return // an id nobody opened: dropped
        if (frame.type === 'term.closed') this.termViews.delete(frame.term_id)
        return this.sendTo(sock, 'to_app', raw)
      }
      case 'card.code': {
        // like the real relay (core/hub-bridge-frames.ts): to the one socket that sent that card.resolve, and nothing is stored
        const sock = this.refSockets.get(frame.ref)
        if (sock) this.sendTo(sock, 'to_app', raw)
        return
      }
      case 'turn.push':
        // the real relay pushes it as a reply and keeps nothing for the apps (core/hub-bridge-frames.ts): acked, never sent on
        return this.sendTo(ws, 'to_bridge', mkFrame('ack', { ref: frame.id }))
      case 'app.response': {
        const sock = this.appReqs.get(frame.request_id)
        if (!sock) return // unknown or expired request id: dropped
        if (frame.state !== 'pending_card') this.appReqs.delete(frame.request_id)
        return this.sendTo(sock, 'to_app', raw)
      }
      default: {
        // A frame the relay already stored is acked again before anything else looks at it (hub.ts processBridgeDurable).
        if (!this.alreadyStored(frame)) {
          const bad = frame.type === 'card.create' ? cardProblem(frame.card) : null
          if (bad) return this.error(ws, 'to_bridge', 'bad_frame', `card rejected: ${bad}`, frame.id)
          const refused = this.opts.rejectBridgeFrame?.(raw) ?? bridgeFrameRefusal(frame, this.bridgeFeatures)
          if (refused) return this.error(ws, 'to_bridge', refused.code, refused.message, frame.id)
        }
        this.forwardBridgeFrame(ws, frame, raw)
      }
    }
  }

  private alreadyStored(frame: Frame): boolean {
    return BRIDGE_STORED.has(frame.type) && this.seenBridgeIds.has(frame.id)
  }

  /** bridge -> relay -> apps. Durable frames are stamped, acked and echoed to every app; a re-sent one is acked again and nothing more. */
  private forwardBridgeFrame(
    ws: WebSocket | null,
    frame: Frame,
    raw: Record<string, unknown>,
    httpAck?: { seq?: number },
  ) {
    const reack = (seq: number) => {
      if (httpAck) httpAck.seq = seq
      else if (ws) this.sendTo(ws, 'to_bridge', mkFrame('ack', { ref: frame.id, seq }))
    }
    const dup = this.seenBridgeIds.get(frame.id)
    if (dup !== undefined && BRIDGE_STORED.has(frame.type)) return reack(dup)
    if (frame.type === 'session.agents') this.lastAgents = raw.agents as Record<string, unknown>
    if (frame.type === 'session.state' && this.lastAgents && this.lastAgents.session_id !== frame.state.session_id)
      this.lastAgents = undefined // a new session retires the old one's rows
    let out = raw
    if (BRIDGE_STORED.has(frame.type)) {
      out = this.stamp(raw)
      const seq = (out.relay as { seq: number }).seq
      this.seenBridgeIds.set(frame.id, seq)
      reack(seq)
      if (frame.type === 'config.sync') {
        this.config = frame.config
        this.sentConfig = raw.config as AgentConfigT
      }
    }
    if (frame.type === 'card.create') this.cards.put(frame.card)
    // The Mac's card.update is the card's new state on the relay (core/hub.ts setCardState), so a later tap meets it.
    if (frame.type === 'card.update')
      this.cards.update(frame.card_id, {
        state: frame.state,
        ...(frame.resolution ? { resolution: frame.resolution } : {}),
        ...(frame.result ? { result: frame.result } : {}),
      })
    // The Mac pinned a device (the real relay's auth module does this on device.pinned).
    if (frame.type === 'device.pinned' && frame.ok) this.pinned.add(frame.device_id)
    // a history page goes to the socket that asked for it, once, and to no one else; a page nobody asked for is dropped (as the hub does)
    if (frame.type === 'history.page') {
      const asker = this.historyAskers.get(frame.request_id)
      this.historyAskers.delete(frame.request_id)
      if (asker) this.sendTo(asker, 'to_app', out)
      return
    }
    if (BRIDGE_TO_APPS.has(frame.type)) {
      this.rec.record('to_app', out, JSON.stringify(out))
      for (const a of this.receivers(frame.type)) a.send(JSON.stringify(out))
    }
  }

  // ---- app socket ----------------------------------------------------------------------------------------------

  /** What the app gets as `ready`: the full one, or (device not pinned yet) the handshake part only (hub.ts ready(forApp)). */
  private appReady(full: boolean, helloFeatures: readonly string[]) {
    return this.ready({
      ...appReadyFeatures(this.opts, helloFeatures, full),
      ...(full ? appReadyState(this.config, this.sentConfig, this.lastAgents) : {}),
    })
  }

  private isPinned(ws: WebSocket): boolean {
    const s = this.sessions.get(ws)
    return !s?.needsPin || (s.helloDevice !== undefined && this.pinned.has(s.helloDevice))
  }

  /** The Mac pinned this socket's device since the last look: hand over the real `ready` and what it missed (hub.ts refreshPairing). */
  private refreshPairing(ws: WebSocket) {
    if (!this.limited.has(ws) || !this.isPinned(ws)) return
    this.limited.delete(ws)
    this.sendTo(ws, 'to_app', this.appReady(true, this.appHello.get(ws) ?? []))
    const since = this.sessions.get(ws)?.helloSeq ?? 0
    if (since > 0) this.sendCatchup(ws, since)
  }

  /** The app sockets that may receive a frame of this type: a pairing-only one gets handshake types and nothing of the owner's data. */
  private receivers(type: string, except?: WebSocket): WebSocket[] {
    const out: WebSocket[] = []
    for (const ws of [...this.apps]) {
      if (ws === except) continue
      this.refreshPairing(ws)
      if (this.limited.has(ws) && !PAIRING_OUT.has(type)) continue
      out.push(ws)
    }
    return out
  }

  /** A card.update the relay makes itself: stored, then sent to every app that may see it. */
  private fanOutStamped(frame: Record<string, unknown>) {
    const stamped = this.stamp(frame)
    this.rec.record('to_app', stamped, JSON.stringify(stamped))
    for (const ws of this.receivers(String(stamped.type))) ws.send(JSON.stringify(stamped))
  }

  private onAppSocket(ws: WebSocket) {
    let authed = false
    const timer = setTimeout(() => !authed && ws.close(WS_CLOSE.HANDSHAKE_TIMEOUT), this.opts.helloTimeoutMs ?? 10_000)
    ws.on('close', () => {
      clearTimeout(timer)
      this.apps.delete(ws)
      this.limited.delete(ws)
      this.browser.dropSocket(ws)
    })
    ws.on('message', (data) => {
      const text = data.toString()
      const parsed = parseFrameText(text, { authenticated: authed, direction: 'app_to_relay' })
      if (!parsed.ok) {
        if (!authed) return void ws.close(parsed.code === 'too_large' ? WS_CLOSE.FRAME_TOO_LARGE : WS_CLOSE.BAD_FRAME)
        this.error(ws, 'to_app', parsed.code, parsed.message, (parsed.raw as Record<string, unknown> | undefined)?.id)
        return
      }
      const raw = parsed.raw as Record<string, unknown>
      this.rec.record('from_app', raw, text)
      const frame = parsed.frame
      const session = this.sessions.get(ws)
      if (!authed) {
        if (frame.type !== 'hello' || frame.role !== 'app') return void ws.close(WS_CLOSE.UNAUTHORIZED)
        // A tab holding a device key the session has since replaced (hub.ts appHello).
        if (session?.device && session.device !== frame.device_id)
          return void ws.close(WS_CLOSE.UNAUTHORIZED, 'device_changed')
        authed = true
        clearTimeout(timer)
        if (session) {
          session.helloDevice = frame.device_id
          session.helloSeq = frame.last_seq
        }
        this.apps.add(ws)
        // Pairing only until the Mac pins the device: the handshake `ready`, no owner data, no frame but the handshake ones.
        const pinned = this.isPinned(ws)
        if (!pinned) this.limited.add(ws)
        this.appHello.set(ws, frame.client.features ?? [])
        this.sendTo(ws, 'to_app', this.appReady(pinned, frame.client.features ?? []))
        if (pinned && frame.last_seq > 0) this.sendCatchup(ws, frame.last_seq)
        return
      }
      this.refreshPairing(ws)
      if (this.limited.has(ws) && !PAIRING_IN.has(frame.type))
        return this.error(ws, 'to_app', 'device_not_pinned', 'this device is not pinned by your Mac yet', frame.id)
      // Listed in the protocol but handled by nobody yet: the real relay takes it and does nothing (frame-table.ts `live`).
      if (NOT_LIVE.has(frame.type)) return
      // Only a signed frame names a device the relay checks (core/hub.ts ownerDeviceOk); another frame's device_id is not read.
      const signedBy = (raw as { device_id?: unknown }).device_id
      if (
        DEVICE_CHECKED.has(frame.type) &&
        session?.device &&
        typeof signedBy === 'string' &&
        signedBy !== session.device
      )
        return this.error(ws, 'to_app', 'unauthorized', 'frame signed by a device other than this session', frame.id)
      this.onAppFrame(ws, frame, raw)
    })
  }

  /** Catch-up page: at most 200 frames, `to_seq` is the last included seq and `more` says whether any remain. */
  private sendCatchup(ws: WebSocket, sinceSeq: number) {
    const floor = this.opts.bufferFloor
    if (floor !== undefined && sinceSeq + 1 < floor) {
      this.sendTo(ws, 'to_app', mkFrame('catchup.reset', { min_seq: floor }))
      sinceSeq = floor - 1
    }
    const all = this.stored.filter((s) => ((s.relay as { seq: number }).seq ?? 0) > sinceSeq)
    const page = all.slice(0, CATCHUP_PAGE)
    if (page.length === 0) return
    const last = ((page[page.length - 1] as Record<string, unknown>).relay as { seq: number }).seq
    this.sendTo(
      ws,
      'to_app',
      mkFrame('catchup.batch', { from_seq: sinceSeq + 1, to_seq: last, frames: page, more: all.length > page.length }),
    )
  }

  private onAppFrame(ws: WebSocket, frame: Frame, raw: Record<string, unknown>) {
    if (SCHEDULE_OWNER.has(frame.type)) return this.onScheduleFrame(ws, frame, raw)
    if (V2_READ.has(frame.type)) return this.onReadFrame(ws, frame, raw)
    if (frame.type.startsWith('browser.')) return this.browser.fromApp(ws, frame, raw)
    // every term.* an app may send (the direction was checked as the frame was read)
    if (frame.type.startsWith('term.') && 'term_id' in frame) {
      if (frame.type === 'term.open') {
        if (!this.bridgeConnected)
          return this.sendTo(
            ws,
            'to_app',
            mkFrame('error', { ref: frame.id, code: 'mac_offline', message: 'your Mac is offline' }),
          )
        this.termViews.set(frame.term_id, ws)
        this.readRefs.set(frame.id, ws) // the Mac's error about this open goes back to the asker
      } else if (this.termViews.get(frame.term_id) !== ws) return // only the socket that opened the view
      if (frame.type === 'term.input') this.readRefs.set(frame.id, ws) // the Mac's error about a key goes back to the asker
      if (frame.type === 'term.close') this.termViews.delete(frame.term_id)
      return void this.sendToBridge(raw, { durable: false })
    }
    if (frame.type === 'app.request') {
      if (!this.bridgeConnected)
        return this.sendTo(
          ws,
          'to_app',
          mkFrame('app.response', {
            view_id: frame.view_id,
            request_id: frame.request_id,
            state: 'failed',
            error: { code: 'mac_offline', message: 'Your Mac is offline.' },
          }),
        )
      this.appReqs.set(frame.request_id, ws)
      return void this.sendToBridge(raw, { durable: false })
    }
    if (OWNER_FRAMES.has(frame.type)) {
      // A replayed owner frame (same id) is acked again and never forwarded twice.
      const dup = this.seenOwnerIds.get(frame.id)
      if (dup !== undefined) return this.sendTo(ws, 'to_app', mkFrame('ack', { ref: frame.id, seq: dup }))
    }
    switch (frame.type) {
      case 'ping':
        return this.sendTo(ws, 'to_app', mkFrame('pong', { nonce: frame.nonce }))
      case 'message': {
        const dup = this.seenClientMsg.get(frame.client_msg_id)
        if (dup !== undefined) return this.sendTo(ws, 'to_app', mkFrame('ack', { ref: frame.id, seq: dup }))
        const stamped = this.stamp(raw)
        const seq = (stamped.relay as { seq: number }).seq
        this.seenClientMsg.set(frame.client_msg_id, seq)
        this.seenOwnerIds.set(frame.id, seq)
        this.refSockets.set(frame.id, ws)
        this.sendTo(ws, 'to_app', mkFrame('ack', { ref: frame.id, seq }))
        const message: MessageT = {
          id: frame.client_msg_id,
          thread_id: frame.thread_id,
          seq,
          author: 'owner',
          kind: 'text',
          format: 'plain',
          attachments: frame.attachments,
          via: 'app',
          created_at: now(),
          text: frame.text,
          // like the real relay (hub.ts): the quote survives the echo
          ...(frame.reply_to ? { reply_to: frame.reply_to } : {}),
        }
        this.sendToApps(mkFrame('message.stored', { client_msg_id: frame.client_msg_id, message }))
        return this.forwardOwnerFrame(stamped)
      }
      case 'card.resolve': {
        // Like the real relay (core/hub.ts, core/cards.ts): a card it never carried is not pending; then expired, already
        // decided and a changed card are each refused by name. No step-up, high risk or not (2026-11-14).
        const known = this.cards.get(frame.card_id)
        if (!known) return this.error(ws, 'to_app', 'card_not_pending', 'unknown card', frame.id)
        const refused = this.cards.checkResolve(frame)
        if (refused) {
          this.error(ws, 'to_app', refused.code, refused.message, frame.id)
          // A card that lapsed by the clock is expired for good, and every app is told (hub.ts expireCard).
          if (refused.expired && this.cards.expire(refused.expired.id))
            this.fanOutStamped(
              mkFrame('card.update', { card_id: refused.expired.id, state: 'expired', reason: 'expired' }),
            )
          return
        }
        this.cards.update(frame.card_id, { state: 'resolved' })
        this.resolveRefs.set(frame.id, frame.card_id)
        return this.acceptOwnerFrame(ws, frame.id, raw)
      }
      case 'session.control':
      case 'thread.session.control':
        return this.acceptOwnerFrame(ws, frame.id, raw)
      case 'agent.recover':
        // Like the real relay: only supported recovery actions go on; a restore from an old app is told it needs the Mac now
        if (!AgentRecoverAction.or(MacUpdateAction).safeParse(frame.action).success)
          return this.error(ws, 'to_app', 'bad_frame', RECOVER_NEEDS_MAC_TEXT, frame.id)
        if (!this.bridgeConnected) return this.error(ws, 'to_app', 'mac_offline', 'your Mac is offline', frame.id)
        return this.acceptOwnerFrame(ws, frame.id, raw)
      case 'plugin.add.request':
        // Like the real relay: queued for the Mac, never for one that is away
        if (!this.bridgeConnected) return this.error(ws, 'to_app', 'mac_offline', 'your Mac is offline', frame.id)
        return this.acceptOwnerFrame(ws, frame.id, raw)
      case 'config.patch': {
        const check = checkConfigPatch(frame.patch)
        // Like the real relay: a field the app may never change is refused here and never reaches the Mac.
        if (!check.ok)
          return this.error(ws, 'to_app', 'config_field_forbidden', `field not allowed: ${check.path}`, frame.id)
        // like the real relay: no passkey step-up for any setting (2026-11-14)
        return this.acceptOwnerFrame(ws, frame.id, raw)
      }
      case 'inbox.update': {
        const answer = () => {
          if (this.inboxError)
            return this.error(ws, 'to_app', this.inboxError, 'The relay could not save that.', frame.id)
          // The relay owns inbox state: store, ack, tell the owner's other devices. The bridge does not receive it.
          const stamped = this.stamp(raw)
          this.sendTo(ws, 'to_app', mkFrame('ack', { ref: frame.id, seq: (stamped.relay as { seq: number }).seq }))
          for (const a of this.receivers('inbox.update', ws)) this.sendTo(a, 'to_app', stamped)
        }
        if (this.holdInboxAnswers) {
          this.heldInboxAnswers.push({ ws, answer })
          return
        }
        return answer()
      }
      case 'thread.read':
        for (const a of this.receivers('thread.read', ws)) this.sendTo(a, 'to_app', raw)
        return
      case 'thread.unread': {
        // Like the real relay: the mark goes just under the thread's newest counting row (a non-silent agent reply); with
        // none stored the answer carries a count and no mark. Every device gets it, the sender included.
        let last = 0
        for (const e of this.stored) {
          const seq = (e.relay as { seq: number } | undefined)?.seq ?? 0
          const msg = e.message as { thread_id?: string; author?: string } | undefined
          if (e.type === 'reply' && !e.silent && msg?.thread_id === frame.thread_id && msg.author !== 'owner')
            last = Math.max(last, seq)
        }
        const mark = last > 0 ? { up_to_seq: last - 1 } : {}
        const out = mkFrame('thread.unread', { thread_id: frame.thread_id, ...mark, count: 1 })
        for (const a of this.receivers('thread.unread')) this.sendTo(a, 'to_app', out)
        return
      }
      case 'thread.warm': // like the real relay: to a connected Mac only, nothing stored or answered
        return void this.sendToBridge(raw, { durable: false })
      case 'catchup.request':
        return this.sendCatchup(ws, frame.since_seq)
      case 'history.request':
        if (!this.bridgeConnected) {
          return this.sendTo(
            ws,
            'to_app',
            mkFrame('history.page', {
              request_id: frame.request_id,
              thread_id: frame.thread_id,
              messages: [],
              has_more: false,
              unavailable: 'mac_offline',
            }),
          )
        }
        // an `error{ref}` from the Mac (unsigned, forged, replayed) goes back to this socket, like the real relay does
        this.readRefs.set(frame.id, ws)
        this.historyAskers.set(frame.request_id, ws)
        return void this.sendToBridge(raw, { durable: false })
      case 'media.fetch':
        if (!this.bridgeConnected) return this.error(ws, 'to_app', 'mac_offline', 'your Mac is offline', frame.id)
        this.readRefs.set(frame.id, ws) // the Mac's refusal (unsigned, forged, replayed) goes back to this socket
        return void this.sendToBridge(raw, { durable: false })
      case 'thread.sleep': // this relay sends no `thread_use`, so no app offers it
      case 'thread.done': // this relay keeps no statuses, so there is no needs_you to end: taken, and nothing is answered
      case 'visibility':
      case 'hello':
      case 'pong':
      case 'error':
        return
      default:
        return this.error(ws, 'to_app', 'bad_frame', `unexpected ${frame.type} from app`, raw.id)
    }
  }

  /** Signed v2 reads: forwarded live, never stored, answered to the asking socket only; offline = mac_offline at once. */
  private onReadFrame(ws: WebSocket, frame: Frame, raw: Record<string, unknown>) {
    if (refusesSecretRead(frame.type, this.appHello.get(ws)))
      return this.error(ws, 'to_app', 'bad_frame', 'This app needs updating before it can send that.', frame.id)
    if (!this.bridgeConnected) return this.error(ws, 'to_app', 'mac_offline', 'Your Mac is offline.', frame.id)
    const rid = String((raw as { request_id?: unknown }).request_id)
    if (this.readReqs.has(rid)) return
    this.readReqs.set(rid, {
      ws,
      want: V2_READ_RESPONSE_FOR[frame.type as keyof typeof V2_READ_RESPONSE_FOR],
      frameId: frame.id,
    })
    this.readRefs.set(frame.id, ws)
    this.sendToBridge(raw, { durable: false })
  }

  /** Owner schedule frames: forwarded live to the bridge without a seq or a buffer entry (S4). */
  private onScheduleFrame(ws: WebSocket, frame: Frame, raw: Record<string, unknown>) {
    if (this.scheduleSeen.has(frame.id)) return this.sendTo(ws, 'to_app', mkFrame('ack', { ref: frame.id }))
    if (!this.bridgeConnected) return this.error(ws, 'to_app', 'mac_offline', 'Your Mac is offline.', frame.id)
    this.scheduleSeen.add(frame.id)
    this.scheduleRefs.set(frame.id, ws)
    const rid = (raw as { request_id?: unknown }).request_id
    if (typeof rid === 'string') this.scheduleReqs.set(rid, ws)
    this.sendToBridge(raw, { durable: false })
  }

  private acceptOwnerFrame(ws: WebSocket, id: string, raw: Record<string, unknown>) {
    const stamped = this.stamp(raw)
    const seq = (stamped.relay as { seq: number }).seq
    this.seenOwnerIds.set(id, seq)
    this.refSockets.set(id, ws)
    this.sendTo(ws, 'to_app', mkFrame('ack', { ref: id, seq }))
    this.forwardOwnerFrame(stamped)
  }
  /** Strips `stepup_token` (an older app's, never checked; the bridge never sees it) and buffers for the bridge. */
  private forwardOwnerFrame(stamped: Record<string, unknown>) {
    const { stepup_token: _drop, ...forwarded } = stamped
    this.sendToBridge(forwarded)
  }
}
