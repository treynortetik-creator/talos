// The relay's volume goes back to an earlier backup (docs/SETUP.md step 2.6): the relay is stopped, relay.sqlite is replaced by
// a copy taken before, and nothing of the relay runs in between (unlike `restore-snapshot`). Real relay and real auth module;
// the Mac is a FakeBridge that keeps its BridgeState across the restore, as the real one keeps its history.sqlite.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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
import { BridgeState, FakeApp, FakeBridge, sleep, t, waitFor } from '@talos-app/testkit'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { CATCHUP_PAGE } from '../../src/core/hub-types.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { runtimeOf } from '../../src/core/runtime.ts'
import { Store } from '../../src/core/store.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { restoreSnapshot } from '../../src/snapshot.ts'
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
const closeAll = async () => {
  for (const c of open.splice(0)) await c.close().catch(() => {})
}
const stop = async () => {
  await closeAll()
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
async function connectPhone(p: Phone, lastSeq = 0): Promise<FakeApp> {
  const headers = { Cookie: p.cookie, Origin: ORIGIN }
  const a = new FakeApp({ relayWs: ws(), headers, deviceKey: p.device, lastSeq })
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

const restart = async () => {
  await stop()
  await start()
}
/** A second relay process on the same database (a deploy: the new one starts while the old one still has the Mac). */
function otherProcess(): Store {
  const { crypto, clock } = (relay as RunningRelay).services
  const db = new Database(join(dir, 'relay.sqlite'))
  open.push({ close: async () => void db.close() })
  return new Store(db, crypto, clock)
}

/** One reply, then the backup, then five more: the phone (its number is returned) and the Mac have seen all six. */
async function lastNight(): Promise<{ phone: Phone; seen: number }> {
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
  return { phone, seen: a.lastSeq }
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

it('replies sent after the backup is put back all reach a phone that was away', async () => {
  const { phone, seen } = await lastNight()
  await putBack()
  const mac = await connectMac()
  for (let i = 0; i < 8; i++) mac.reply('general', `after ${i}.`)
  await waitFor(() => store().countAppEventsAfter(0) >= 9, t(10_000))
  const back = await connectPhone(phone, seen)
  await sleep(t(500))
  expect(missingFrom(frames(back), 'after', 8)).toEqual([])
})

it('rows the relay stored before the Mac was back reach a phone that comes after it', async () => {
  const { phone, seen } = await lastNight()
  await putBack()
  for (let i = 0; i < 8; i++) relayStores(`early ${i}.`)
  await connectMac()
  const back = await connectPhone(phone, seen)
  await sleep(t(500))
  expect(missingFrom(frames(back), 'early', 8)).toEqual([])
})

it('a phone that was back before the Mac is sent what it skipped once the Mac connects', async () => {
  const { phone, seen } = await lastNight()
  await putBack()
  for (let i = 0; i < 8; i++) relayStores(`early ${i}.`)
  const back = await connectPhone(phone, seen)
  await sleep(t(300))
  expect(missingFrom(frames(back), 'early', 8)).not.toEqual([]) // nothing can tell yet
  await connectMac()
  await sleep(t(500))
  expect(missingFrom(frames(back), 'early', 8)).toEqual([])
})

it('a catch-up of several pages after the restore ends, and holds every row', async () => {
  const { phone, seen } = await lastNight()
  await putBack()
  const n = CATCHUP_PAGE + 20
  for (let i = 0; i < n; i++) relayStores(`early ${i}.`)
  await connectMac()
  const back = await connectPhone(phone, seen)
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

it('the Mac is told once that the relay went back, and again in each ready, and the numbering passes every old number', async () => {
  const { seen } = await lastNight()
  expect(macState.seenSeq).toBe(seen)
  await putBack()
  const held = store().maxSeq()
  expect(held).toBeLessThan(seen)
  const mac = await connectMac()
  const told = readyOf(mac)
  expect(told.went_back?.from_seq).toBe(held)
  expect(told.went_back?.to_seq).toBeGreaterThanOrEqual(seen)
  expect(told.server_seq).toBe(told.went_back?.to_seq)
  await mac.close()
  const again = await connectMac()
  expect(readyOf(again).went_back).toEqual(told.went_back) // the same time, not a second one
  expect(relayStores('next').relay.seq).toBe((told.went_back?.to_seq ?? 0) + 1)
})

it('a backup from before an earlier restore put back later: phones from either time miss nothing', async () => {
  const { phone, seen } = await lastNight()
  await putBack()
  const mac = await connectMac()
  const a = await connectPhone(phone, seen)
  mac.reply('general', 'between the two')
  await a.expectFrame('reply', (f) => f.message.text === 'between the two')
  const seenLater = a.lastSeq
  await waitFor(() => macState.seenSeq >= seenLater, t(5000))
  await putBack()
  for (let i = 0; i < 8; i++) relayStores(`second ${i}.`)
  await connectMac()
  for (const from of [seen, seenLater]) {
    const back = await connectPhone(phone, from)
    await sleep(t(300))
    expect(missingFrom(frames(back), 'second', 8)).toEqual([])
  }
})

it('a plain relay restart is not a restore: same numbering, and a phone is sent only what is new to it', async () => {
  const { phone, seen } = await lastNight()
  await stop()
  await start()
  relayStores('stored before the Mac was back')
  const mac = await connectMac()
  expect(readyOf(mac).went_back).toBeUndefined()
  expect(readyOf(mac).server_seq).toBe(seen + 1)
  const back = await connectPhone(phone, seen)
  const page = await back.expectFrame('catchup.batch', () => true)
  expect(page.from_seq).toBe(seen + 1)
  expect(page.frames).toHaveLength(1)
})

// Each step is rows the relay stores while the Mac is away ('r') or one more relay restart ('|').
it.each(['rrrrrrrr|', '|rrrrrrrr', 'r|rrrrrrr', 'rrr|rrrrr|', '|rrr|||rrrrr|'])(
  'relay restarts before the Mac is back do not hide the restore: %s',
  async (steps) => {
    const { phone, seen } = await lastNight()
    await putBack()
    const held = store().maxSeq()
    let n = 0
    for (const s of steps) {
      if (s === '|') await restart()
      else relayStores(`early ${n++}.`)
    }
    const went = readyOf(await connectMac()).went_back
    expect(went?.from_seq).toBe(held)
    expect(went?.to_seq).toBeGreaterThan(Math.max(seen, held + n))
    const back = await connectPhone(phone, seen)
    await sleep(t(300))
    expect(missingFrom(frames(back), 'early', n)).toEqual([])
  },
)

it('restarts while the Mac is away, with no restore, are not one', async () => {
  const { seen } = await lastNight()
  for (let i = 0; i < 3; i++) {
    await restart()
    relayStores(`away ${i}.`)
  }
  await restart()
  for (let i = 0; i < 2; i++) {
    const ready = readyOf(await connectMac())
    expect(ready.went_back).toBeUndefined()
    expect(ready.server_seq).toBe(seen + 3)
    await restart()
  }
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
  await sleep(t(300))
  expect(missingFrom(frames(back), 'early', 8)).toEqual([])
})

// Every way the old process can tell the Mac a number above the one the new process's first row followed.
it.each(
  ['ack', 'pong', 'ready', 'owner message'].flatMap((by) => [
    [by, 'moves to it'] as const,
    [by, 'comes after one more restart'] as const,
  ]),
)(
  'two relay processes overlapping in a deploy are not a restore: the Mac hears of the new rows by %s, then %s',
  async (by, then) => {
    await start()
    const phone = await pair()
    let mac = await connectMac()
    const a = await connectPhone(phone)
    const next = otherProcess()
    relayStores('from the new process', next)
    const seq = relayStores('and one more', next).relay.seq
    if (by === 'ack') mac.reply('general', 'stored by the old process')
    else if (by === 'pong') mac.send({ type: 'ping', nonce: 'n' })
    else if (by === 'ready') {
      await mac.close()
      mac = await connectMac()
    } else await a.sendMessage('general', 'hello')
    await waitFor(() => macState.seenSeq >= seq, t(5000))
    relayStores('and again', next)
    if (then === 'moves to it') return expect(next.wentBack.onBridgeHello(macState.seenSeq)).toBeNull()
    await restart()
    expect(readyOf(await connectMac()).went_back).toBeUndefined()
  },
)

it('restore-snapshot after a volume restore keeps what the relay knows of it', async () => {
  const { phone, seen } = await lastNight()
  await putBack()
  const name = 'relay-20261201T000000000Z-before-v9.9.9.sqlite'
  mkdirSync(join(dir, 'snapshots'), { recursive: true })
  store()
    .db.prepare('VACUUM INTO ?')
    .run(join(dir, 'snapshots', name))
  const swap = async () => {
    await stop()
    restoreSnapshot(dir, name)
    await start()
  }
  for (let i = 0; i < 8; i++) relayStores(`gone ${i}.`)
  await swap() // the Mac has not been back yet: its number was passed by rows it knows nothing of
  for (let i = 0; i < 3; i++) relayStores(`early ${i}.`)
  const went = readyOf(await connectMac()).went_back
  expect(went).toBeDefined()
  await swap() // and now it has: the stretch is still known
  expect(readyOf(await connectMac()).went_back).toEqual(went)
  for (let i = 0; i < 3; i++) relayStores(`late ${i}.`)
  const back = await connectPhone(phone, seen)
  await sleep(t(300))
  expect(missingFrom(frames(back), 'late', 3)).toEqual([])
  expect((await back.expectFrame('catchup.batch', () => true)).from_seq).toBe((went?.from_seq ?? 0) + 1)
})
