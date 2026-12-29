// The real hub and SQLite store, driven through fake connections without a network listener.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeKeyPair,
  bindingFrom,
  createDeviceKey,
  type DeviceKey,
  generateBridgeKey,
  signChallenge,
  signOwnerFrame,
} from '@talos-app/protocol'
import { buildCard, type FakeClock, fakeClock, waitScale } from '@talos-app/testkit'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import type { Conn } from '../../src/core/hub.ts'
import { createRelayServices, runtimeOf } from '../../src/core/runtime.ts'
import { registerModules } from '../../src/modules.ts'
import { buildApp } from '../../src/routes.ts'
import type { Logger } from '../../src/services.ts'
import { testEnv } from '../helpers/fake-services.ts'
import { installTestAuth } from '../helpers/test-auth.ts'

export async function startLocalRelay(clock: FakeClock, log?: Logger) {
  const bridgeKey = await generateBridgeKey()
  const dir = mkdtempSync(join(tmpdir(), 'talos-hub-'))
  const env = testEnv({ DATA_DIR: dir, TRUST_PROXY_HOPS: '1' })
  const services = createRelayServices({ env, clock, disk: () => null, ...(log ? { log } : {}) })
  const runtime = runtimeOf(services)
  function stop() {
    runtime.stop()
    services.db.close()
    resetAuthImplementation()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    installTestAuth({ bridgeKey })
    await registerModules(services)
    runtime.start()
    return { dir, bridgeKey, runtime, app: buildApp(services), stop }
  } catch (error) {
    stop()
    throw error
  }
}

export const START_ISO = '2026-10-28T15:00:00.000Z'

export type LogEntry = { to: string; frame: unknown } | { to: string; closed: number; reason?: string }

export class FakeConn implements Conn {
  closed: { code: number; reason?: string } | null = null
  /** Bytes the socket has queued and not yet written (a slow phone); a test sets it. */
  buffered = 0
  constructor(
    readonly name: string,
    private log: LogEntry[],
  ) {}
  send(text: string, _packed?: boolean): void {
    this.log.push({ to: this.name, frame: JSON.parse(text) })
  }
  close(code: number, reason?: string): void {
    if (this.closed) return // a socket that is already closed ignores a second close, as a real one does
    this.closed = { code, ...(reason ? { reason } : {}) }
    this.log.push({ to: this.name, closed: code, ...(reason ? { reason } : {}) })
  }
  terminate(): void {}
  bufferedAmount(): number {
    return this.buffered
  }
}

type Attached = { onMessage(text: string): void; onClose(): void }

export type Replay = {
  relay: Awaited<ReturnType<typeof startLocalRelay>>
  clock: FakeClock
  log: LogEntry[]
  device: DeviceKey
  bridgeKey: BridgeKeyPair
  /** Opens an app socket for a session; `pinned: false` is a device the Mac has not approved. */
  app(name: string, opts?: { deviceId?: string | null; pinned?: boolean }): { conn: FakeConn; at: Attached }
  /** Opens a bridge socket and answers its challenge with `key` (default: the key the relay trusts). */
  bridge(
    name: string,
    opts?: { key?: BridgeKeyPair; features?: string[]; badSig?: boolean },
  ): Promise<{ conn: FakeConn; at: Attached }>
  /** Sends one frame text and waits until the hub has handled everything queued before it. */
  appSend(a: { conn: FakeConn; at: Attached }, frame: Record<string, unknown> | string): Promise<void>
  bridgeSend(a: { conn: FakeConn; at: Attached }, frame: Record<string, unknown> | string): Promise<void>
  hello(a: { conn: FakeConn; at: Attached }, extra?: Record<string, unknown>): Promise<void>
  signed(frame: Record<string, unknown>): Promise<Record<string, unknown>>
  stop(): Promise<void>
}

let counter = 0
/** A fixed, valid ULID for the nth id of a run: the same on every run. */
export const uid = (prefix = ''): string => `${prefix}01HXTEST${String(++counter).padStart(18, '0')}`
const fid = () => uid()

export const frame = (type: string, fields: Record<string, unknown> = {}) => ({
  v: 1,
  type,
  id: fid(),
  ts: START_ISO,
  ...fields,
})

export async function startReplay(opts: { log?: Logger } = {}): Promise<Replay> {
  counter = 0
  const clock = fakeClock(START_ISO)
  const relay = await startLocalRelay(clock, opts.log)
  const { bridgeKey } = relay
  const device = await createDeviceKey()
  const log: LogEntry[] = []
  const hub = relay.runtime.hub

  const barrier = async (a: { conn: FakeConn; at: Attached }) => {
    // A socket the hub already closed is not pinged: the hub would close it a second time, which a real socket ignores and
    // the transcript should not show. For one that closes while handling this frame, the wait ends when it closes.
    if (a.conn.closed) return
    // A ping is answered after every frame queued before it on the same socket, so the pong marks the end of the work.
    const nonce = `sync${++counter}`.padEnd(8, '0')
    const before = log.length
    a.at.onMessage(JSON.stringify(frame('ping', { nonce })))
    // Wait on the pong itself, not a fixed number of turns: a loaded machine can take more turns than any count, and a
    // barrier that gave up early let the test read the transcript before the hub had answered.
    const deadline = Date.now() + 3000 * waitScale()
    for (;;) {
      if (a.conn.closed) break
      if (log.slice(before).some((e) => 'frame' in e && (e.frame as { nonce?: string }).nonce === nonce)) break
      if (Date.now() > deadline) throw new Error('the hub never answered the barrier ping')
      await new Promise<void>((r) => setImmediate(r))
    }
    // drop the barrier's own pong from the transcript
    for (let i = log.length - 1; i >= before; i--) {
      const e = log[i] as LogEntry
      if ('frame' in e && (e.frame as { nonce?: string }).nonce === nonce) log.splice(i, 1)
    }
  }
  const text = (f: Record<string, unknown> | string) => (typeof f === 'string' ? f : JSON.stringify(f))

  const r: Replay = {
    relay,
    clock,
    log,
    device,
    bridgeKey,
    app(name, opts = {}) {
      const conn = new FakeConn(name, log)
      const deviceId = opts.deviceId === undefined ? device.deviceId : opts.deviceId
      const session = {
        sessionId: `test-${deviceId ?? 'none'}${opts.pinned === false ? '-unpinned' : ''}`,
        deviceId,
      }
      const at = hub.attachApp(conn, { session, ip: '203.0.113.7' })
      return { conn, at }
    },
    async bridge(name, opts = {}) {
      const conn = new FakeConn(name, log)
      const at = hub.attachBridge(conn, { ip: '203.0.113.9', relayHost: 'relay.example.com' })
      const challenge = log
        .map((e) => e)
        .reverse()
        .find((e) => e.to === name && 'frame' in e && (e.frame as { type?: string }).type === 'challenge') as
        | { frame: { nonce: string; relay_host: string; server_time: number } }
        | undefined
      const key = opts.key ?? bridgeKey
      const sig = await signChallenge(
        key.privateKey,
        opts.badSig ? { ...challenge!.frame, nonce: 'not-the-nonce' } : challenge!.frame,
      )
      at.onMessage(
        JSON.stringify(
          frame('hello', {
            role: 'bridge',
            key_id: key.keyId,
            sig,
            client: { name: 'replay', version: '0', ...(opts.features ? { features: opts.features } : {}) },
            agent_config_rev: 0,
          }),
        ),
      )
      const a = { conn, at }
      await barrier(a)
      return a
    },
    async appSend(a, f) {
      a.at.onMessage(text(f))
      await barrier(a)
    },
    async bridgeSend(a, f) {
      a.at.onMessage(text(f))
      await barrier(a)
    },
    async hello(a, extra = {}) {
      await r.appSend(
        a,
        frame('hello', {
          role: 'app',
          device_id: device.deviceId,
          last_seq: 0,
          visible: true,
          client: { version: '0.0.0', standalone: true, platform: 'test' },
          ...extra,
        }),
      )
    },
    signed: (f) => signOwnerFrame({ ...f, device_id: device.deviceId }, device.privateKey),
    async stop() {
      relay.stop()
    },
  }
  return r
}
export { bindingFrom, buildCard }

export const sent = (r: Replay, name: string, from = 0) =>
  r.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Record<string, unknown>] : []))
export const ofType = (r: Replay, name: string, type: string, from = 0) =>
  sent(r, name, from).filter((f) => f.type === type)

export function onDisk(dir: string, needles: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else {
        const body = readFileSync(p)
        for (const n of needles) if (body.includes(n)) hits.push(e.name)
      }
    }
  }
  walk(dir)
  return hits
}

export function recordingLogger() {
  const lines: string[] = []
  const record = (...args: unknown[]) => void lines.push(JSON.stringify(args))
  const logger: Logger = { debug: record, info: record, warn: record, error: record, child: () => logger }
  return { lines, logger }
}
