// Hunt: a socket opened on a session BEFORE device/verify attached a device (the shell path reconnects right after
// enroll/session) never leaves the pairing-only mode when the Mac says y: the hub keeps the session snapshot with
// deviceId null, so sessionPinned() stays false for that socket.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, generateBridgeKey } from '@talos-app/protocol'
import { FakeApp, type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: RunningRelay
let clock: FakeClock
let dir: string
let app: FakeApp | null = null
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'talos-hunt-pin-'))
  clock = fakeClock('2026-11-01T20:00:00.000Z')
  const bridgeKey = await generateBridgeKey()
  relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'development',
      DATA_DIR: dir,
      PUBLIC_ORIGIN: 'https://relay.example.com',
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      BRIDGE_PUBKEY: bridgeKey.publicKeyB64,
      LOG_LEVEL: 'silent',
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
    clock,
  })
})
afterEach(async () => {
  await app?.close().catch(() => undefined)
  await relay.stop()
  resetAuthImplementation()
  rmSync(dir, { recursive: true, force: true })
})

it('a socket opened before device/verify gets the real ready once the Mac pins that device', async () => {
  const core = authState(relay.services).core
  const key = await createDeviceKey()
  // enroll/session (or enroll/verify): a session with no device yet
  const token = core.createSessionForCode('code-1')
  app = new FakeApp({
    relayWs: `ws://127.0.0.1:${relay.port}`,
    headers: { Cookie: `${COOKIE_NAME}=${token}`, Origin: 'https://relay.example.com' },
    deviceKey: key,
  })
  const first = await app.connect()
  expect((first as { paired?: boolean }).paired ?? false).toBe(false)
  // device/verify on the same session: device written and attached to the session
  const sessionId = core.db.prepare('select id from auth_sessions').pluck().get() as string
  core.upsertDevice({
    id: key.deviceId as never,
    name: 'Shell',
    pubkeyJwk: key.publicJwk,
    credentialId: null,
    binding: 'b',
    codeId: 'code-1',
  })
  core.attachDevice(sessionId, key.deviceId)
  // the Mac answers y (what the device.pinned bridge handler does)
  core.setPinned(key.deviceId, true)
  relay.services.bus.revalidateApps()
  // A pinned device's socket must now be told it is paired (a second `ready`), not stay pairing-only.
  const second = await app
    .expectFrame('ready', () => true, { since: app.rec.length, timeoutMs: t(2000) } as never)
    .catch(() => null)
  expect(second, 'no real ready after pin: the socket stays pairing-only').not.toBeNull()
})

it('control: a socket whose session already had the (unpinned) device DOES get the real ready on pin', async () => {
  const core = authState(relay.services).core
  const key = await createDeviceKey()
  core.upsertDevice({
    id: key.deviceId as never,
    name: 'Shell',
    pubkeyJwk: key.publicJwk,
    credentialId: null,
    binding: 'b',
    codeId: 'code-1',
  })
  const token = core.createSession(null, key.deviceId)
  app = new FakeApp({
    relayWs: `ws://127.0.0.1:${relay.port}`,
    headers: { Cookie: `${COOKIE_NAME}=${token}`, Origin: 'https://relay.example.com' },
    deviceKey: key,
  })
  await app.connect()
  const since = app.rec.length
  core.setPinned(key.deviceId, true)
  relay.services.bus.revalidateApps()
  const second = await app.expectFrame('ready', () => true, { since, timeoutMs: t(2000) } as never).catch(() => null)
  expect(second).not.toBeNull()
})

const mkApp = (core: ReturnType<typeof authState>['core'], key: Awaited<ReturnType<typeof createDeviceKey>>) => {
  const token = core.createSessionForCode('code-1')
  app = new FakeApp({
    relayWs: `ws://127.0.0.1:${relay.port}`,
    headers: { Cookie: `${COOKIE_NAME}=${token}`, Origin: 'https://relay.example.com' },
    deviceKey: key,
  })
  return app
}
const attachAndPin = (core: ReturnType<typeof authState>['core'], key: Awaited<ReturnType<typeof createDeviceKey>>) => {
  const sessionId = core.db.prepare('select id from auth_sessions').pluck().get() as string
  core.upsertDevice({
    id: key.deviceId as never,
    name: 'Shell',
    pubkeyJwk: key.publicJwk,
    credentialId: null,
    binding: 'b',
    codeId: 'code-1',
  })
  core.attachDevice(sessionId, key.deviceId)
  core.setPinned(key.deviceId, true)
  relay.services.bus.revalidateApps()
}

it('after the pin, a message from that socket is accepted (acked with the sent frame id)', async () => {
  const core = authState(relay.services).core
  const key = await createDeviceKey()
  const a = mkApp(core, key)
  await a.connect()
  attachAndPin(core, key)
  const since = a.rec.length
  const sent = await a.sendMessage('main', 'hello after pin')
  const ack = await a.expectFrame('ack', (f) => f.ref === sent.id, { since, timeoutMs: t(2000) } as never)
  expect(ack.ref).toBe(sent.id)
})

it('R1-1: hello said device X, device/verify attached and the Mac pinned Y: closed device_changed, never unlimited', async () => {
  const core = authState(relay.services).core
  const x = await createDeviceKey()
  const y = await createDeviceKey()
  const a = mkApp(core, x)
  await a.connect()
  const ws = (a as unknown as { ws: import('ws').WebSocket }).ws
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  )
  attachAndPin(core, y)
  const c = await Promise.race([closed, new Promise<null>((r) => setTimeout(() => r(null), t(2000)))])
  expect(c, 'the socket stayed open').not.toBeNull()
  expect(c).toEqual({ code: 4401, reason: 'device_changed' })
  const readies = a.rec.frames.filter((f) => f.direction === 'in' && f.raw.type === 'ready')
  expect(readies.length, 'a second (real) ready was sent').toBe(1)
})

it('R1-1/R1-2: hello X, device X attached and pinned: unlimited, and the use of X is recorded', async () => {
  const core = authState(relay.services).core
  const x = await createDeviceKey()
  const a = mkApp(core, x)
  await a.connect()
  attachAndPin(core, x)
  const since = a.rec.length
  const sent = await a.sendMessage('main', 'hi')
  await a.expectFrame('ack', (f) => f.ref === sent.id, { since, timeoutMs: t(2000) } as never)
  expect(core.device(x.deviceId)?.lastUsedAt, 'use of the device was not recorded').not.toBeNull()
})
