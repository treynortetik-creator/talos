// The real socket client on a scripted socket and a fake clock.
import { vi } from 'vitest'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

export const START_ISO = '2026-10-28T15:00:00.000Z'

export type Step = { dir: 'app->relay' | 'relay->app' | 'event'; frame?: unknown; text?: string }

/** The socket the client is given. Nothing is sent anywhere: the test decides what the relay says. */
export class ScriptedSocket {
  static all: ScriptedSocket[] = []
  static log: Step[] = []
  static OPEN = 1
  static CLOSED = 3
  static CONNECTING = 0
  static CLOSING = 2
  readonly OPEN = 1
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null
  onerror: (() => void) | null = null
  readonly sent: string[] = []
  constructor(readonly url: string) {
    ScriptedSocket.all.push(this)
    ScriptedSocket.log.push({ dir: 'event', text: `socket ${ScriptedSocket.all.length} opened` })
    queueMicrotask(() => {
      this.readyState = 1
      this.onopen?.()
    })
  }
  send(data: string) {
    this.sent.push(data)
    let frame: unknown = data
    try {
      frame = JSON.parse(data)
    } catch {}
    ScriptedSocket.log.push({ dir: 'app->relay', frame })
  }
  close(code = 1000) {
    this.drop(code)
  }
  /** The relay says something. */
  receive(frame: unknown) {
    const data = typeof frame === 'string' ? frame : JSON.stringify(frame)
    let shown: unknown = data
    try {
      shown = JSON.parse(data)
    } catch {}
    ScriptedSocket.log.push({ dir: 'relay->app', frame: shown })
    this.onmessage?.({ data })
  }
  /** The link ends (a close from the relay, or the network). */
  drop(code: number, reason?: string) {
    if (this.readyState === 3) return
    this.readyState = 3
    ScriptedSocket.log.push({
      dir: 'event',
      text: `socket ${ScriptedSocket.all.indexOf(this) + 1} closed ${code}${reason ? ` ${reason}` : ''}`,
    })
    this.onclose?.({ code, ...(reason ? { reason } : {}) })
  }
}

/** WebCrypto calls that have started and not finished: the signer runs on a real thread, so settle waits for these. */
let cryptoInFlight = 0
function trackCrypto() {
  const subtle = crypto.subtle as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
  for (const name of ['sign', 'digest', 'generateKey', 'importKey', 'exportKey', 'verify']) {
    const real = (subtle[name] as (...a: unknown[]) => Promise<unknown>).bind(crypto.subtle)
    vi.spyOn(subtle, name).mockImplementation((...a: unknown[]) => {
      cryptoInFlight++
      return real(...a).finally(() => {
        cryptoInFlight--
      })
    })
  }
}

let counter = 0
/** A fixed, valid ULID for the nth id of a run. */
export const uid = (prefix = ''): string => `${prefix}01HXTEST${String(++counter).padStart(18, '0')}`

export const srv = (type: string, fields: Record<string, unknown> = {}) => ({
  v: 1,
  type,
  id: uid(),
  ts: START_ISO,
  ...fields,
})

export const readyFrame = (extra: Record<string, unknown> = {}) =>
  srv('ready', {
    session_id: 'sess_replay0001',
    policy: { max_frame_bytes: 262144, ping_ms: 25000 },
    server_seq: 0,
    presence: { bridge_online: true, last_seen: START_ISO, queue_depth: 0 },
    ...extra,
  })

export type Run = {
  client: SocketClient
  sockets: typeof ScriptedSocket
  /** The most recent socket. */
  sock(): ScriptedSocket
  /** Lets promises, the signer and timers at the current fake time run until nothing more happens. */
  settle(): Promise<void>
  stop(): void
}

/** `storage`: the device's storage, to load a page again on what an earlier run saved (a reload, a newer build). */
export async function startRun(
  opts: { pinned?: boolean; storage?: ReturnType<typeof createMemoryStorage> } = {},
): Promise<Run> {
  counter = 0
  ScriptedSocket.all = []
  ScriptedSocket.log = []
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(new Date(START_ISO))
  trackCrypto()
  const client = createSocketClient({
    storage: opts.storage ?? createMemoryStorage(),
    WebSocketImpl: ScriptedSocket as unknown as typeof WebSocket,
    wsUrl: 'wss://relay.example.com/ws',
    backoff: { baseMs: 1000, maxMs: 4000, random: () => 0.5 },
    isOnline: () => true,
    isVisible: () => true,
    clientInfo: { version: '0.0.0', standalone: true, platform: 'replay' },
    now: () => Date.now(),
  })
  const run: Run = {
    client,
    sockets: ScriptedSocket,
    sock: () => ScriptedSocket.all[ScriptedSocket.all.length - 1] as ScriptedSocket,
    async settle() {
      // Real crypto finishes on a real macrotask; stop once nothing is sent and the state stops changing.
      let still = 0
      let last = ''
      for (let i = 0; i < 2000 && still < 6; i++) {
        await new Promise<void>((r) => setImmediate(r))
        await vi.advanceTimersByTimeAsync(0)
        const now = `${ScriptedSocket.log.length}|${JSON.stringify(snapshot(client))}`
        still = now === last && cryptoInFlight === 0 ? still + 1 : 0
        last = now
      }
    },
    stop() {
      client.close()
      vi.restoreAllMocks()
      vi.useRealTimers()
    },
  }
  await client.ensureDevice()
  await client.start({ pinned: opts.pinned ?? true })
  await run.settle()
  return run
}

/** The part of the client's state that the screens read, as plain data. */
function snapshot(client: SocketClient) {
  const s = client.store.getState()
  return {
    connection: s.connection,
    devicePinned: s.devicePinned,
    lastSeq: s.lastSeq,
    serverSeq: s.serverSeq ?? null,
    readySeq: s.readySeq ?? null,
    presence: s.presence,
    unread: s.unread,
    readUpto: s.readUpto ?? {},
    messages: s.messages,
    cards: s.cards,
    statuses: s.statuses,
    catchup: s.catchup,
    outbox: client.outboxSize(),
    meta: client.meta.getState(),
  }
}
