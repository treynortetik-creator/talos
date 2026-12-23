// gate-reads: apps/bridge/src/*
// A phone the Mac already pinned signs out and signs in again with a new setup code: it proves its key, so nobody is asked and
// nobody has to be at the Mac. Someone who only knows its id and public key gets nothing.
// REAL relay over HTTP and WebSocket, and the REAL Mac side (Enrollment, DeviceStore); FakeBridge is only the socket.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeKeyPair,
  bindingMac,
  createExtractableDeviceKeyForTests,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  generateBridgeKey,
  newEnrollCode,
  signBridgeHttp,
  signDeviceProof,
} from '@talos-app/protocol'
import { FakeBridge, t } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DeviceStore } from '../../../bridge/src/devices.ts'
import type { EnrollFiles } from '../../../bridge/src/enroll-files.ts'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

// bridge modules import bun's sqlite at load; nothing in this test opens a database
vi.mock('bun:sqlite', () => ({ Database: class {} }))

// By a computed name: a static import would pull bun's own types, which change `fetch`, into the relay's type check.
type Mac = { files: EnrollFiles; onEnrolled(f: never): Promise<void>; poll(): Promise<void> }
const enrollmentModule = new URL('../../../bridge/src/enrollment.ts', import.meta.url).pathname
const { Enrollment } = (await import(enrollmentModule)) as {
  Enrollment: new (ctx: never, agentDir: () => string | undefined) => Mac
}

const ORIGIN = 'https://relay.example.com'
let relay: RunningRelay
let key: BridgeKeyPair
let dir: string
let base: string
let bridge: FakeBridge
let macNow = Date.now()
let devices: DeviceStore
let mac: Mac

beforeEach(async () => {
  macNow = Date.now()
  dir = mkdtempSync(join(tmpdir(), 'talos-signs-in-again-'))
  key = await generateBridgeKey()
  relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'development',
      DATA_DIR: join(dir, 'relay'),
      PUBLIC_ORIGIN: ORIGIN,
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      BRIDGE_PUBKEY: key.publicKeyB64,
      LOG_LEVEL: 'silent',
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
  })
  base = `http://127.0.0.1:${relay.port}`
  bridge = await new FakeBridge({ relayWs: `ws://127.0.0.1:${relay.port}`, key }).connect()
  const enrollPending = join(dir, 'enroll-pending')
  mkdirSync(enrollPending, { recursive: true })
  devices = new DeviceStore(join(dir, 'devices.json'))
  const quiet = () => {}
  mac = new Enrollment(
    {
      paths: { enrollPending, onboardingDir: join(dir, 'onboarding') },
      devices,
      clock: { now: () => macNow },
      log: { info: quiet, warn: quiet, security: quiet, debug: quiet, error: quiet },
      transport: {
        sendDurable: async (f: { type: string }) => {
          if (f.type === 'device.pinned') bridge.send(f as never)
        },
      },
    } as never,
    () => undefined,
  )
})
afterEach(async () => {
  await bridge.close()
  await relay.stop()
  resetAuthImplementation()
  rmSync(dir, { recursive: true, force: true })
})

let n = 0
const post = (path: string, body: unknown, cookie?: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'x-talos-csrf': '1',
      'content-type': 'application/json',
      'x-real-ip': `198.51.100.${(n++ % 250) + 1}`,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  })
const get = (path: string, cookie: string) => fetch(`${base}${path}`, { headers: { cookie } })
const cookieOf = (r: Response) =>
  `${COOKIE_NAME}=${new RegExp(`${COOKIE_NAME}=([A-Za-z0-9_-]+)`).exec(r.headers.get('set-cookie') ?? '')?.[1]}`

/** `talos-app enroll`: the pending file on the Mac, the hash at the relay. */
async function enroll() {
  const code = newEnrollCode()
  const codeAuth = deriveEnrollAuth(code)
  const hash = enrollAuthHash(codeAuth)
  const codeId = enrollCodeId(hash)
  const expires_at = new Date(Date.now() + 600_000).toISOString()
  mac.files.writePending(codeId, { code, created_at: new Date(macNow).toISOString(), expires_at })
  const raw = JSON.stringify({ code_id: codeId, code_auth_hash: hash, expires_at })
  const authorization = await signBridgeHttp({
    privateKey: key.privateKey,
    keyId: key.keyId,
    method: 'POST',
    pathWithQuery: '/bridge/enroll',
    body: raw,
    ts: Math.floor(Date.now() / 1000),
  })
  expect((await fetch(`${base}/bridge/enroll`, { method: 'POST', headers: { authorization }, body: raw })).status).toBe(
    200,
  )
  return { code, codeAuth, codeId }
}

type Dev = Awaited<ReturnType<typeof createExtractableDeviceKeyForTests>>
/** The phone app's runEnrollment: a session from the code, device/verify, and the key proof when the relay asks for one. */
async function phonePairs(c: Awaited<ReturnType<typeof enroll>>, dev: Dev): Promise<string> {
  const cookie = cookieOf(await post('/api/auth/enroll/session', { code_auth: c.codeAuth }))
  const body = {
    device: { id: dev.deviceId, name: 'iPhone', pubkey_jwk: dev.publicJwk },
    binding: bindingMac(deriveEnrollBind(c.code), dev.deviceId, dev.publicJwk),
    code_auth: c.codeAuth,
  }
  let res = await post('/api/auth/device/verify', body, cookie)
  if (res.status === 409) {
    const { challenge } = (await res.json()) as { challenge: string }
    const sig = await signDeviceProof(dev.privateKey, { nonce: challenge, codeId: c.codeId, deviceId: dev.deviceId })
    res = await post('/api/auth/device/verify', { ...body, proof: { nonce: challenge, sig } }, cookie)
  }
  expect(res.status).toBe(202)
  const f = await bridge.expectFrame('device.enrolled', (x) => x.code_id === c.codeId, { direction: 'in' })
  await mac.onEnrolled(f as never)
  return cookie
}
const pinned = async (cookie: string) =>
  ((await (await get('/api/me', cookie)).json()) as { device_pinned: boolean }).device_pinned

async function pairedOnce() {
  const dev = await createExtractableDeviceKeyForTests()
  const a = await enroll()
  const first = await phonePairs(a, dev)
  expect(await pinned(first)).toBe(false) // a new device waits for the y
  mac.files.writeAnswer(a.codeId, { yes: true, device_id: dev.deviceId })
  await mac.poll().catch(() => {}) // the notice to the agent has nowhere to go in this rig
  await expect.poll(() => pinned(first), { timeout: t(3000), message: 'pinned by the y' }).toBe(true)
  return { dev, first }
}

it('a paired phone that signs out and in again stays paired when nobody answers the Mac', async () => {
  const { dev, first } = await pairedOnce()
  expect((await post('/api/auth/logout', {}, first)).status).toBe(204)
  const b = await enroll()
  const again = await phonePairs(b, dev)
  // what the pairing page polls: true at once, so it says "This device is ready" and leaves the four words
  expect(await pinned(again)).toBe(true)
  expect((await get('/api/devices', again)).status).toBe(200)

  macNow += 10 * 60_000 + 1000 // nobody answers; the bridge's own 10 s poll gives up
  await mac.poll()
  bridge.send({ type: 'ping', nonce: 'after' } as never)
  await bridge.expectFrame('pong', (f) => f.nonce === 'after', { direction: 'in' })

  expect(devices.pinnedKey(dev.deviceId), 'the Mac itself still trusts this phone').toBeDefined()
  expect({ pinned: await pinned(again), devices: (await get('/api/devices', again)).status }).toEqual({
    pinned: true,
    devices: 200,
  })
})

/** The device half with only what is not secret: the id and the public key, no signature. */
async function strangerPairs(c: Awaited<ReturnType<typeof enroll>>, dev: Dev) {
  const cookie = cookieOf(await post('/api/auth/enroll/session', { code_auth: c.codeAuth }))
  const res = await post(
    '/api/auth/device/verify',
    {
      device: { id: dev.deviceId, name: 'iPhone', pubkey_jwk: dev.publicJwk },
      binding: bindingMac(deriveEnrollBind(c.code), dev.deviceId, dev.publicJwk),
      code_auth: c.codeAuth,
    },
    cookie,
  )
  return { cookie, status: res.status }
}
const passTheMac = async (codeId: string) => {
  const f = await bridge.expectFrame('device.enrolled', (x) => x.code_id === codeId, { direction: 'in' })
  await mac.onEnrolled(f as never)
}
const relaySaw = async () => {
  bridge.send({ type: 'ping', nonce: `n${n++}` } as never)
  const nonce = `n${n - 1}`
  await bridge.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
}

it('a relay that lost its device list: a stranger with the code, the id and the public key is asked about, and gets nothing', async () => {
  const { dev } = await pairedOnce()
  authState(relay.services).core.db.exec('delete from auth_sessions; delete from auth_devices')
  const c = await enroll()
  const stranger = await strangerPairs(c, dev)
  expect(stranger.status).toBe(202) // the relay does not know the device, so it asks for no proof
  await passTheMac(c.codeId)
  await relaySaw()
  expect(mac.files.readConfirm(c.codeId)?.device_id).toBe(dev.deviceId) // the owner is asked
  expect(await pinned(stranger.cookie)).toBe(false)
  expect((await get('/api/devices', stranger.cookie)).status).toBe(403)

  // the real phone then signs in with its own code: it is let in, and the stranger's session does not ride along
  const d = await enroll()
  const phone = await phonePairs(d, dev)
  await expect
    .poll(() => pinned(phone), { timeout: t(3000), message: 'the phone is back with nobody at the Mac' })
    .toBe(true)
  expect((await get('/api/devices', phone)).status).toBe(200)
  expect((await get('/api/devices', stranger.cookie)).status).toBe(401)
  expect(mac.files.readConfirm(c.codeId)).toBeUndefined() // the open question about this id is gone with it
  macNow += 10 * 60_000 + 1000
  await mac.poll()
  await relaySaw()
  expect(await pinned(phone)).toBe(true)
})

it('a phone that was never paired still waits for the y, and silence gives it nothing', async () => {
  const dev = await createExtractableDeviceKeyForTests()
  const c = await enroll()
  const cookie = await phonePairs(c, dev)
  macNow += 10 * 60_000 + 1000
  await mac.poll()
  await relaySaw()
  expect(await pinned(cookie)).toBe(false)
  // coming back with its key proved makes it no more trusted: the Mac never pinned it
  const d = await enroll()
  const again = await phonePairs(d, dev)
  await relaySaw()
  expect(mac.files.readConfirm(d.codeId)?.device_id).toBe(dev.deviceId)
  expect(await pinned(again)).toBe(false)
})

/** Past the ten minutes a question waits, with the Mac's own poll and the relay caught up. */
async function silence() {
  macNow += 10 * 60_000 + 1000
  await mac.poll().catch(() => {})
  await relaySaw()
}
const stands = async (cookie: string) => ({
  pinned: await pinned(cookie),
  devices: (await get('/api/devices', cookie)).status,
})

it('a question left open on an older code cannot unpin the phone the owner then said yes to', async () => {
  const dev = await createExtractableDeviceKeyForTests()
  const a = await enroll()
  await phonePairs(a, dev) // the terminal was closed: nobody answers this one
  macNow += 60_000
  const b = await enroll()
  const phone = await phonePairs(b, dev)
  mac.files.writeAnswer(b.codeId, { yes: true, device_id: dev.deviceId })
  await mac.poll().catch(() => {})
  await expect.poll(() => pinned(phone), { timeout: t(3000), message: 'pinned by the y' }).toBe(true)
  await silence()
  expect(devices.pinnedKey(dev.deviceId)).toBeDefined()
  expect(await stands(phone)).toEqual({ pinned: true, devices: 200 })
})

it('a yes not acted on yet when the phone proves itself on a newer code: silence on the newer one unpins nothing', async () => {
  const { dev } = await pairedOnce()
  authState(relay.services).core.db.exec('delete from auth_sessions; delete from auth_devices')
  const a = await enroll()
  await phonePairs(a, dev) // the relay lost its list, so no proof is asked and the Mac asks the owner
  mac.files.writeAnswer(a.codeId, { yes: true, device_id: dev.deviceId })
  const b = await enroll()
  const phone = await phonePairs(b, dev)
  await mac.poll().catch(() => {})
  await expect.poll(() => pinned(phone), { timeout: t(3000), message: 'pinned by the y' }).toBe(true)
  await silence()
  expect(await stands(phone)).toEqual({ pinned: true, devices: 200 })
})
