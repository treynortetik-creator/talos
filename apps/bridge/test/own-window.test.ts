// The Mac's own window pairing without the four words (src/own-window.ts): each case is one way it must not run, answer
// or pin. The relay call is a stand-in; the bridge is a real one in a temp home, handed `device.enrolled` directly.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, fstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { bindingMac, createDeviceKey, deriveEnrollBind, fingerprintWords, signDeviceProof } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { loadEnv, paths } from '../src/config.ts'
import { DeviceStore } from '../src/devices.ts'
import { type ConfirmFile, EnrollFiles } from '../src/enroll-files.ts'
import { diskSync } from '../src/fsutil.ts'
import { cmdOwnWindow, MAX_LINE_BYTES, type OwnWindowCli } from '../src/own-window.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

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

test('after a change of server only the click connects the window, and the chat says so', async () => {
  await fresh()
  writeFileSync(paths(h.home).ownWindowUsed, 'press\n')
  await failed(child(), 'used')
  const c = child({}, ['--pressed'])
  await toYes(c)
  await h.bridge.enrollment.poll()
  expect(await c.done).toBe(0)
  const line = await h.relay.expectFrame('reply', (f) => f.message.author === 'system', { direction: 'from_bridge' })
  expect(line.message.text).toStartWith('New device connected: "Mac app"')
})

test('a server that lost its data takes back the key this Mac trusts without a click, and no other', async () => {
  await fresh()
  const key = await createDeviceKey()
  const own = { id: key.deviceId, name: 'Mac app', pubkey_jwk: key.publicJwk, pinned_at: '2026-10-01T00:00:00.000Z' }
  writeDevices([own])
  writeFileSync(paths(h.home).ownWindowUsed, `again ${own.id}\n`)
  const answer = async (c: Child, by: Key, signed: boolean) => {
    await c.said('ready')
    const { nonce, code_id: codeId } = c.out[0]!.again as { nonce: string; code_id: string }
    const sig = await signDeviceProof(by.privateKey, { nonce, codeId, deviceId: by.deviceId })
    c.send({ t: 'key', jwk: by.publicJwk, ...(signed ? { sig } : {}) })
  }
  for (const [by, signed] of [[await createDeviceKey(), true] as const, [key, false] as const]) {
    const c = child()
    await answer(c, by, signed)
    await failed(c, 'device')
  }
  const c = child()
  await answer(c, key, true)
  await c.said('register')
  expect(devices().list()).toEqual([own])
  c.input.end()
  await failed(c, 'closed')
  mkdirSync(join(h.home, 'own-server'))
  writeFileSync(join(h.home, 'own-server/data-signed-out'), '')
  await failed(child(), 'devices') // the person signed it out: only their click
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

const known = { id: 'd_aaaaaaaaaaaaaaaaaaaa', name: 'phone', pinned_at: '2026-10-01T00:00:00.000Z' }
const unreadablePending = () => {
  rmSync(files().dir, { recursive: true, force: true })
  writeFileSync(files().dir, 'a file where the folder goes')
}
const leftover = () => {
  mkdirSync(files().dir, { recursive: true })
  files().writePending('0123456789abcdef', { code: 'x', created_at: 'x', expires_at: 'x' })
}
const refused: [string, string, Opts, (() => void)?][] = [
  ['the bridge is not live and connected', 'bridge', { bridge: 'warn' }],
  ['the relay address holds a path', 'relay', { url: `${ORIGIN}/sub` }],
  ['the key cannot be loaded', 'relay', { noKey: true }],
  ['a device is known', 'devices', {}, () => writeDevices([known])],
  ['a device was revoked', 'devices', {}, () => writeDevices([{ ...known, revoked_at: 'x' }])],
  ['the device list is unreadable', 'devices', {}, () => writeDevices('{')],
  ['another enrolment is pending', 'pending', {}, leftover],
  ['the pending folder is unreadable', 'pending', {}, unreadablePending],
]
for (const [name, why, opts, before] of refused) {
  test(`${name}: manual, and not spent`, async () => {
    await fresh()
    before?.()
    const c = child(opts)
    await failed(c, why)
    expect([used(), c.calls, c.out.length]).toEqual([false, [], 1])
  })
}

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
  const log = readFileSync(join(h.home, 'bridge.log'), 'utf8')
  expect([log.includes('"why":"relay","cause":"Error"'), log.includes('is away')]).toEqual([true, false])
  await nothingPinned()
  const again = child()
  await failed(again, 'used')
  expect(again.calls).toEqual([])
})

test('two at once: one gets a code, the other nothing', async () => {
  await fresh()
  const a = child()
  const b = child()
  const loser = await Promise.race([a.done.then(() => a), b.done.then(() => b)])
  const winner = loser === a ? b : a
  await winner.said('ready')
  expect(loser.out.map((m) => m.t)).toEqual(['manual'])
  expect([a.calls.length + b.calls.length, files().codeIds().length]).toEqual([1, 1])
  winner.send({ t: 'stop' })
  await winner.done
})

test('an agent session, by any of its variables even empty, gets no line and spends nothing', async () => {
  await fresh()
  for (const v of ['CLAUDECODE', 'TALOS_APP_WORKER_NONCE', 'TALOS_APP_WORKER_THREAD', 'TALOS_SESSION_ROLE']) {
    const c = child({ raw: { [v]: '' } })
    expect([await c.done, c.out, c.calls, used()], v).toEqual([1, [], [], false])
  }
})

test('through the real CLI: no bridge here is manual, and an agent session is refused', async () => {
  const home = join(tempHome(), 'app')
  const env = { TALOS_APP_HOME: home, TALOS_APP_RELAY_URL: 'http://127.0.0.1:1' }
  const run = async (extra: Record<string, string>) => {
    const out: string[] = []
    const emit = (l: string) => out.push(l)
    const io = { out: emit, err: () => {}, prompt: async () => '', sleep: async () => {}, now: Date.now, emit }
    return [await runCli(['enroll-own-window'], io, { ...env, ...extra }), out]
  }
  expect(await run({})).toEqual([1, ['{"t":"manual","why":"bridge"}']])
  expect(await run({ CLAUDECODE: '1' })).toEqual([1, []])
  expect(await run({ TALOS_SESSION_ROLE: 'worker' })).toEqual([1, []])
  expect(existsSync(paths(home).ownWindowUsed)).toBe(false)
})

// every failure before the yes is a no: nothing is pinned and the code is withdrawn
const off = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'A'.repeat(43) }
/** The last id character is past the four bytes the words come from. */
const sameWords = (id: string) => `${id.slice(0, -1)}${id.endsWith('a') ? 'b' : 'a'}`

/** The bridge's question is put there by hand, about another device than the app's, and the app says go on. */
const askedAbout = (make: (own: Key, other: Key) => [string, Key['publicJwk']]) => async (c: Child) => {
  const { key, codeId } = await toRegister(c)
  const [id, jwk] = make(key, await createDeviceKey())
  expect(fingerprintWords(sameWords(key.deviceId))).toEqual(fingerprintWords(key.deviceId))
  const asked = { device_id: id, name: 'x', fingerprint: [], pubkey_jwk: jwk, created_at: new Date().toISOString() }
  files().writeConfirm(codeId, asked)
  c.send({ t: 'registered', ok: true })
}

const failures: [string, string, (c: Child) => unknown][] = [
  ['stop', 'stopped', (c) => c.send({ t: 'stop' })],
  ['a closed pipe', 'closed', (c) => c.input.end()],
  ['a line that is not JSON', 'line', (c) => c.send('yes\n')],
  ['an unknown field', 'line', (c) => c.send({ t: 'key', jwk: off, extra: 1 })],
  ['another step', 'line', (c) => c.send({ t: 'registered', ok: true })],
  ['a point off the curve', 'line', (c) => c.send({ t: 'key', jwk: off })],
  ['a line over 8 KB', 'line', (c) => c.send('a'.repeat(MAX_LINE_BYTES + 1))],
  [
    'a second line behind the key',
    'line',
    async (c) => {
      const line = JSON.stringify({ t: 'key', jwk: (await createDeviceKey()).publicJwk })
      c.send(`${line}\n${line}\n`)
    },
  ],
  ['20 s of silence', 'timeout', (c) => c.later(21_000)],
  ['a foreign key asked about', 'device', askedAbout((_, o) => [o.deviceId, o.publicJwk])],
  ['a foreign id, same four words', 'device', askedAbout((own) => [sameWords(own.deviceId), own.publicJwk])],
  ['the same id with another key', 'device', askedAbout((own, o) => [own.deviceId, o.publicJwk])],
  [
    'the app says the relay refused the device',
    'registration',
    async (c) => {
      await toRegister(c)
      c.send({ t: 'registered', ok: false })
    },
  ],
  [
    'more than 45 s in all, each step within its 20',
    'timeout',
    async (c) => {
      c.later(15_000)
      c.send({ t: 'key', jwk: (await createDeviceKey()).publicJwk })
      await c.said('register')
      c.later(15_000)
      c.send({ t: 'registered', ok: true })
      const seen = c.ticks()
      await waitFor(() => c.ticks() > seen + 3, 3000, 'the line to be taken')
      c.later(16_000)
    },
  ],
  [
    'the app goes away with a question open, one enroll --confirm never sees',
    'closed',
    async (c) => {
      const { codeId, ask } = await toRegister(c)
      await ask()
      expect(files().readConfirm(codeId)).toBeDefined()
      expect(files().awaitingAnswer()).toEqual([])
      c.input.end()
    },
  ],
  [
    'a signal ends it, and the code goes with it',
    'closed',
    (c) => {
      c.signal()
      expect(files().codeIds()).toEqual([])
      c.input.end()
    },
  ],
  [
    'a second device on the code',
    'withdrawn',
    async (c) => {
      const { codeId, ask } = await toRegister(c)
      await ask()
      const other = await createDeviceKey()
      const code = files().readPending(codeId)?.own_window_code as string
      const binding = bindingMac(deriveEnrollBind(code), other.deviceId, other.publicJwk)
      await enrol(codeId, { id: other.deviceId, name: 'x', pubkey_jwk: other.publicJwk }, binding)
      c.send({ t: 'registered', ok: true })
    },
  ],
]
for (const [name, why, act] of failures) {
  test(`${name}: no`, async () => {
    await fresh()
    const c = child()
    await c.said('ready')
    await act(c)
    await failed(c, why)
    await nothingPinned()
  })
}

test('a closed pipe, another line and a signal change nothing', async () => {
  await fresh()
  const c = child()
  const { key, codeId } = await toYes(c)
  c.send({ t: 'stop' })
  c.input.end()
  c.signal()
  expect(files().readAnswer(codeId)?.yes).toBe(true)
  await h.bridge.enrollment.poll()
  expect(await c.done).toBe(0)
  expect(devices().pinnedKey(key.deviceId)).toEqual(key.publicJwk)
})

test('a bridge that does not pin within 30 s is unknown, never manual', async () => {
  await fresh()
  const c = child()
  await toYes(c)
  c.later(31_000)
  expect(await c.done).toBe(1)
  expect(c.out.map((m) => m.t)).toEqual(['ready', 'register', 'unknown'])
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
