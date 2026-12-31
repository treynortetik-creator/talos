// The relay's volume goes back to an earlier backup (docs/SETUP.md, "Railway settings"): the relay is stopped, relay.sqlite is replaced by a copy taken before, and nothing of the relay runs in
// between (unlike `restore-snapshot`). Real relay and real auth module; the Mac is a FakeBridge that keeps its BridgeState across the restore, as the real one keeps its history.sqlite.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeKeyPair,
  createDeviceKey,
  type DeviceKey,
  type FrameOf,
  generateBridgeKey,
  newId,
  newUlid,
} from '@talos-app/protocol'
import { BridgeState, FakeApp, FakeBridge, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { CATCHUP_PAGE } from '../../src/core/hub-types.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { runtimeOf } from '../../src/core/runtime.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

vi.setConfig({ testTimeout: t(35_000) })
const ORIGIN = 'https://relay.example.com'
type Phone = { cookie: string; device: DeviceKey }
let dir = ''
let key: BridgeKeyPair
let relay: RunningRelay | null = null
let macState: BridgeState
const open: Array<{ close(): Promise<void> }> = []

const start = async () => {
  resetAuthImplementation()
  relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'test',
      DATA_DIR: dir,
      PUBLIC_ORIGIN: ORIGIN,
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      LOG_LEVEL: 'silent',
      BRIDGE_PUBKEY: key.publicKeyB64,
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
  })
}
const stop = async () => {
  for (const c of open.splice(0)) await c.close().catch(() => {})
  await relay?.stop()
  relay = null
  resetAuthImplementation()
}
const store = () => runtimeOf((relay as RunningRelay).services).store
const ws = () => `ws://127.0.0.1:${relay?.port}`

async function pair(): Promise<Phone> {
  const { core } = authState((relay as RunningRelay).services)
  core.addCredential({ credentialId: 'cred', publicKey: new Uint8Array([1]), counter: 0, deviceName: 'My phone' })
  const device = await createDeviceKey()
  core.upsertDevice({
    id: device.deviceId as never,
    name: 'My phone',
    pubkeyJwk: device.publicJwk,
    credentialId: 'cred',
    binding: 'b',
    codeId: newId('c'),
  })
  core.setPinned(device.deviceId, true)
  return { device, cookie: `${COOKIE_NAME}=${core.createSession('cred', device.deviceId)}` }
}
async function connectPhone(p: Phone, lastSeq = 0, seqRun?: string): Promise<FakeApp> {
  const headers = { Cookie: p.cookie, Origin: ORIGIN }
  const a = new FakeApp({ relayWs: ws(), headers, deviceKey: p.device, lastSeq })
  a.seqRun = seqRun
  open.push(a)
  await a.connect()
  return a
}
async function connectMac(state = macState): Promise<FakeBridge> {
  const b = new FakeBridge({ relayWs: ws(), key, verifyOwner: false, autoReply: false, state })
  open.push(b)
  await b.connect()
  return b
}
const backup = () => {
  store().db.prepare('VACUUM INTO ?').run(join(dir, 'yesterday.backup'))
}
const putBack = async () => {
  await stop()
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `relay.sqlite${s}`), { force: true })
  copyFileSync(join(dir, 'yesterday.backup'), join(dir, 'relay.sqlite'))
  await start()
}
const frames = (x: FakeApp | FakeBridge) => JSON.stringify(x.rec.frames)
const readyOf = (b: FakeBridge) => b.rec.of('ready', 'in')[0] as FrameOf<'ready'>
const missingFrom = (got: string, name: string, n: number) =>
  [...Array(n).keys()].map((i) => `${name} ${i}.`).filter((x) => !got.includes(x))
/** A row the relay stores on its own (a webhook's item), with no Mac connected. */
const relayStores = (text: string, into = store()) =>
  into.appendEvent({
    frame: {
      v: 1,
      type: 'reply',
      id: newUlid(),
      ts: new Date().toISOString(),
      message: {
        id: newId('m'),
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        format: 'markdown',
        text,
        via: 'app',
        created_at: new Date().toISOString(),
      },
    },
    audience: 'app',
    threadId: 'general',
  })

const restart = () => stop().then(start)

/** One reply, then the backup, then five more: the phone (its number is returned) and the Mac have seen all six. */
async function lastNight(): Promise<{ phone: Phone; seen: number; run: string | undefined }> {
  await start()
  const phone = await pair()
  const mac = await connectMac()
  const a = await connectPhone(phone)
  mac.reply('general', 'before the backup')
  await a.expectFrame('reply', (f) => f.message.text === 'before the backup')
  backup()
  for (let i = 0; i < 5; i++) {
    const sent = mac.reply('general', `lost day ${i}`)
    await a.expectFrame('reply', (f) => f.message.text === `lost day ${i}`)
    await mac.expectFrame('ack', (f) => f.ref === sent.id, { direction: 'in' })
  }
  return { phone, seen: a.lastSeq, run: a.seqRun }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-put-back-'))
  key = await generateBridgeKey()
  macState = new BridgeState()
})
afterEach(async () => {
  await stop()
  rmSync(dir, { recursive: true, force: true })
})

it.each(['the Mac', 'only the phone'])('a long catch-up after the restore holds every row, told by %s', async (who) => {
  const { phone, seen, run } = await lastNight()
  await putBack()
  const n = CATCHUP_PAGE + 20
  for (let i = 0; i < n; i++) relayStores(`early ${i}.`)
  await connectMac(who === 'the Mac' ? macState : new BridgeState())
  const back = await connectPhone(phone, seen, run)
  for (;;) {
    const page = back.rec.of('catchup.batch', 'in').at(-1) ?? (await back.expectFrame('catchup.batch', () => true))
    if (!page.more) break
    const pages = back.rec.of('catchup.batch', 'in').length
    expect(pages).toBeLessThan(4) // a page asked for by its number must not start over
    back.send({ type: 'catchup.request', since_seq: page.to_seq })
    await waitFor(() => back.rec.of('catchup.batch', 'in').length > pages, t(5000))
  }
  expect(missingFrom(frames(back), 'early', n)).toEqual([])
})

it('a full disk does not keep the server from starting', async () => {
  await start()
  store().db.exec("create trigger full before insert on core_state begin select raise(abort, 'disk is full'); end")
  await expect(restart()).resolves.toBeUndefined()
})

it('a backup taken while the Mac was away, put back, is still noticed', async () => {
  const { phone } = await lastNight()
  await restart()
  relayStores('in the backup')
  rmSync(join(dir, 'yesterday.backup'))
  backup()
  const mac = await connectMac()
  const a = await connectPhone(phone)
  for (let i = 0; i < 5; i++) mac.reply('general', `lost again ${i}.`)
  await a.expectFrame('reply', (f) => f.message.text === 'lost again 4.')
  await waitFor(() => macState.seenSeq >= a.lastSeq, t(5000))
  const seen = a.lastSeq
  await putBack()
  for (let i = 0; i < 8; i++) relayStores(`early ${i}.`)
  await restart()
  expect(readyOf(await connectMac()).went_back).toBeDefined()
  const back = await connectPhone(phone, seen)
  await waitFor(() => missingFrom(frames(back), 'early', 8).length === 0, t(5000))
})
