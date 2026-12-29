// The Mac's own window pairing without the four words (src/own-window.ts): each case is one way it must not run, answer
// or pin. The relay call is a stand-in; the bridge is a real one in a temp home, handed `device.enrolled` directly.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, fstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createDeviceKey, signDeviceProof } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { loadEnv, paths } from '../src/config.ts'
import { DeviceStore } from '../src/devices.ts'
import { type ConfirmFile, EnrollFiles } from '../src/enroll-files.ts'
import { diskSync } from '../src/fsutil.ts'
import { cmdOwnWindow, type OwnWindowCli } from '../src/own-window.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const ORIGIN = 'https://talos.example.com'
let h: Harness
let told: { device_id?: string; ok?: boolean }[] = []
let news: (string | undefined)[] = []
afterEach(async () => {
  const was = h as Harness | undefined
  h = undefined as never
  await was?.stop()
})

type Msg = Record<string, unknown> & { t: string }
type Key = Awaited<ReturnType<typeof createDeviceKey>>
type Device = { id: string; name: string; pubkey_jwk: Key['publicJwk'] }
type Registered = { device_id: string; session: object; device: { device: Device; binding: string; code_auth: string } }
type Opts = { bridge?: string; url?: string; noKey?: boolean; relay?: () => void; raw?: Record<string, string> }

const files = () => new EnrollFiles(paths(h.home).enrollPending)
const used = () => existsSync(paths(h.home).ownWindowUsed)
const devices = () => new DeviceStore(paths(h.home).devicesJson)
/** A string is written as it is (a damaged file). */
function writeDevices(list: unknown) {
  const text = typeof list === 'string' ? list : JSON.stringify({ version: 1, devices: list })
  writeFileSync(paths(h.home).devicesJson, text)
}

/** A bridge with no device, and what it tells the relay from here on. */
async function fresh() {
  h = await startHarness({ pinApp: false })
  told = []
  news = []
  const transport = h.bridge.ctx.transport
  const send = transport.sendDurable.bind(transport)
  transport.sendDurable = (frame, record) => {
    if (frame.type === 'device.pinned') told.push(frame)
    if (frame.type === 'reply') news.push(frame.message.text)
    return send(frame, record)
  }
}

/** One run over this home: what it said and logged, and a way to write to its stdin and move its clock. */
function child(o: Opts = {}, args: string[] = []) {
  const input = new PassThrough()
  const out: Msg[] = []
  const errs: string[] = []
  const calls: object[] = []
  let skew = 0
  let ticks = 0
  let signal = () => {}
  const cli: OwnWindowCli = {
    relayUrl: () => o.url ?? ORIGIN,
    bridge: () => ({ level: o.bridge ?? 'ok', text: '' }),
    http: async () => {
      if (o.noKey) throw new Error('no key')
      const enroll = async (body: object) => {
        calls.push(body)
        o.relay?.()
        return { ok: true as const }
      }
      return { enroll, descriptor: async () => ({ kind: 'absent' as const }) }
    },
  }
  const io = {
    out: () => {},
    err: (l: string) => errs.push(l),
    prompt: async () => '',
    // the clock is the test's own (`later`); this only gives the bridge and the streams their turn
    sleep: () => new Promise<void>((r) => setTimeout(r, Math.min(++ticks, 2))),
    now: () => Date.now() + skew,
    emit: (l: string) => out.push(JSON.parse(l) as Msg),
    onSignal: (_: unknown, stop: () => void) => {
      signal = stop
      return () => {}
    },
  }
  return {
    done: cmdOwnWindow(loadEnv({ TALOS_APP_HOME: h.home }), args, io, cli, o.raw ?? {}, input),
    out,
    errs,
    calls,
    input,
    said: (type: string) => waitFor(() => out.some((m) => m.t === type), 3000, `the ${type} line`),
    send: (m: unknown) => input.write(typeof m === 'string' ? m : `${JSON.stringify(m)}\n`),
    later: (ms: number) => {
      skew += ms
    },
    signal: () => signal(),
    ticks: () => ticks,
  }
}
type Child = ReturnType<typeof child>

/** The relay's `device.enrolled` for what the child gave the app. */
function enrol(codeId: string, device: Device, binding: string) {
  const frame = { type: 'device.enrolled', device, binding, code_id: codeId, credential_id: 'cred-1' }
  return h.bridge.enrollment.onEnrolled(frame as never)
}

/** Up to the `register` line. */
async function toRegister(c: Child, more = {}) {
  const key = await createDeviceKey()
  await c.said('ready')
  c.send({ t: 'key', jwk: key.publicJwk, ...more })
  await c.said('register')
  const reg = c.out.find((m) => m.t === 'register') as unknown as Registered
  const codeId = files().codeIds()[0] as string
  return { key, reg, codeId, ask: () => enrol(codeId, reg.device.device, reg.device.binding) }
}

/** Up to the yes on disk. */
async function toYes(c: Child, more = {}) {
  const r = await toRegister(c, more)
  c.send({ t: 'registered', ok: true })
  await r.ask()
  await waitFor(() => files().readAnswer(r.codeId) !== undefined, 3000, 'the answer')
  return r
}

async function failed(c: Child, why: string) {
  expect(await c.done).toBe(1)
  expect(c.out.at(-1)).toEqual({ t: 'manual', why })
}

/** Nothing of this run is left that the bridge could pin from. */
async function nothingPinned() {
  await h.bridge.enrollment.poll()
  expect(devices().list()).toEqual([])
  expect(files().codeIds()).toEqual([])
}

test('ready, register, yes, pinned: the app key is pinned, and only the bridge ever holds the code', async () => {
  await fresh()
  const c = child()
  const { key, reg, codeId } = await toYes(c)
  const pending = files().readPending(codeId)
  expect(pending?.code).toBeUndefined() // a bridge too old for the stricter check finds no code
  const device = { id: key.deviceId, name: 'Mac app', pubkey_jwk: key.publicJwk }
  expect(reg.device.device).toEqual(device)
  expect(reg.session).toEqual({ code_auth: reg.device.code_auth })
  expect(files().readAnswer(codeId)).toEqual({ yes: true, device_id: key.deviceId, pubkey_jwk: key.publicJwk })
  await h.bridge.enrollment.poll()
  expect(await c.done).toBe(0)
  expect(c.out.map((m) => m.t)).toEqual(['ready', 'register', 'pinned'])
  expect(c.out[0]).toEqual({ t: 'ready', origin: ORIGIN })
  expect(devices().pinnedKey(key.deviceId)).toEqual(key.publicJwk)
  expect(JSON.stringify([c.out, c.errs, c.calls])).not.toContain(pending?.own_window_code as string)
  for (const secret of [reg.device.code_auth, reg.device.binding])
    expect(JSON.stringify([c.errs, c.calls])).not.toContain(secret)
})

for (const [who, isNews] of [
  ['itself', 0],
  ['a strange key', 1],
  ['an old nonce', 1],
] as const)
  test(`at the server's new port the window signs with ${who}: ${isNews ? 'told as a new device' : 'no news'}`, async () => {
    await fresh()
    const old = await createDeviceKey()
    mkdirSync(join(h.home, 'own-server'))
    const moved = { id: old.deviceId, pubkey_jwk: old.publicJwk }
    writeFileSync(join(h.home, 'own-server/moved-window.json'), JSON.stringify(moved))
    writeFileSync(paths(h.home).ownWindowUsed, 'press\n')
    const c = child({}, ['--pressed'])
    await c.said('ready')
    const asked = c.out[0]!.moved as { nonce: string; code_id: string }
    const { privateKey } = who === 'a strange key' ? await createDeviceKey() : old
    const nonce = who === 'an old nonce' ? 'A'.repeat(43) : asked.nonce
    const was = await signDeviceProof(privateKey, { nonce, codeId: asked.code_id, deviceId: old.deviceId })
    await toYes(c, { was })
    await h.bridge.enrollment.poll()
    expect(await c.done).toBe(0)
    expect(news.filter((l) => l?.startsWith('New device connected')).length).toBe(isNews)
  })

test('the run is spent, flushed with its folder, before the relay hears of a code, and stays spent', async () => {
  await fresh()
  const flushed: string[] = []
  const real = diskSync.fsync
  let atRelay: unknown
  diskSync.fsync = (fd) => {
    flushed.push(fstatSync(fd).isDirectory() ? 'folder' : 'file')
    real(fd)
  }
  try {
    const relay = () => {
      atRelay = [used(), [...flushed]]
      throw new Error('the relay is away')
    }
    await failed(child({ relay }), 'relay')
  } finally {
    diskSync.fsync = real
  }
  expect(atRelay).toEqual([true, ['file', 'folder']])
  await nothingPinned()
  const again = child()
  await failed(again, 'used')
  expect(again.calls).toEqual([])
})

test('an agent session, by any of its variables even empty, gets no line and spends nothing', async () => {
  await fresh()
  for (const v of ['CLAUDECODE', 'TALOS_APP_WORKER_NONCE', 'TALOS_APP_WORKER_THREAD', 'TALOS_SESSION_ROLE']) {
    const c = child({ raw: { [v]: '' } })
    expect([await c.done, c.out, c.calls, used()], v).toEqual([1, [], [], false])
  }
})

const phone = async () => {
  const k = await createDeviceKey()
  return { id: k.deviceId, name: 'phone', pubkey_jwk: k.publicJwk, pinned_at: '2026-10-01T00:00:00.000Z' }
}
async function swapKey(codeId: string) {
  const asked = files().readConfirm(codeId) as ConfirmFile
  files().writeConfirm(codeId, { ...asked, pubkey_jwk: (await createDeviceKey()).publicJwk })
}
const tampered: [string, (codeId: string) => unknown][] = [
  ['another device was pinned meanwhile', async () => writeDevices([await phone()])],
  ['a device was revoked meanwhile', async () => writeDevices([{ ...(await phone()), revoked_at: 'x' }])],
  ['the list became unreadable', () => writeDevices('{')],
  ['a revoke is waiting to be written', () => h.bridge.ctx.devices.markRevokeUnsaved('d_bbbbbbbbbbbbbbbbbbbb')],
  ['the question now holds another key for the same id', swapKey],
]
for (const [name, tamper] of tampered) {
  test(`${name}: nothing is pinned, and the relay is told no`, async () => {
    await fresh()
    const c = child()
    const { key, codeId } = await toYes(c)
    await tamper(codeId)
    await h.bridge.enrollment.poll()
    expect(devices().get(key.deviceId)).toBeUndefined()
    expect(told).toMatchObject([{ device_id: key.deviceId, ok: false }])
    expect(await c.done).toBe(1)
    expect(c.out.at(-1)).toEqual({ t: 'unknown' })
  })
}

// a crash right after the pin leaves the code's three files, and the bridge reads them again
const replays: [string, () => unknown, number][] = [
  ['with nothing changed', () => {}, 1],
  ['after a phone was paired', async () => writeDevices([...devices().list(), await phone()]), 2],
]
for (const [name, between, count] of replays) {
  test(`a replay ${name} keeps the pin and never says no`, async () => {
    await fresh()
    const c = child()
    const { key, codeId } = await toYes(c)
    const names = ['', '.confirm', '.answer'].map((s) => join(files().dir, `${codeId}${s}.json`))
    const kept = names.map((n) => readFileSync(n, 'utf8'))
    await h.bridge.enrollment.poll()
    await c.done
    await between()
    for (const [i, n] of names.entries()) writeFileSync(n, kept[i] as string)
    await h.bridge.enrollment.poll()
    expect(devices().pinnedKey(key.deviceId)).toEqual(key.publicJwk)
    expect([devices().list().length, files().codeIds()]).toEqual([count, []])
    expect(told.map((f) => f.ok)).toEqual([true, true])
  })
}
