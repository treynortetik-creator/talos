// Hunt: a socket whose upgrade passed the session check but whose hello arrives AFTER "sign out everywhere" (or sign-out)
// is not closed by that sign-out's revalidateApps (it skips sockets that have not said hello), and the hello path never
// re-checks the session: the signed-out device gets the full `ready`, its catch-up and live frames until the next ping.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, generateBridgeKey, ROUTE_LIST } from '@talos-app/protocol'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { onWidgetState } from '../../src/core/widgets.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: RunningRelay
let clock: FakeClock
let dir: string
let ws: WebSocket | null = null
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'talos-hunt-hello-'))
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
  ws?.terminate()
  await relay.stop()
  resetAuthImplementation()
  rmSync(dir, { recursive: true, force: true })
})

/** A phone with its own passkey, pinned by the Mac, and its session. */
async function signIn(credentialId: string) {
  const core = authState(relay.services).core
  const key = await createDeviceKey()
  core.addCredential({ credentialId, publicKey: new Uint8Array([1]), counter: 0, deviceName: 'p' })
  core.upsertDevice({
    id: key.deviceId as never,
    name: 'Phone',
    pubkeyJwk: key.publicJwk,
    credentialId,
    binding: credentialId,
    codeId: credentialId,
  })
  core.setPinned(key.deviceId, true)
  return { key, token: core.createSession(credentialId, key.deviceId) }
}
const frame = (fields: Record<string, unknown>) =>
  JSON.stringify({ v: 1, id: '01J00000000000000000000000', ts: new Date(clock.now()).toISOString(), ...fields })
const helloOf = (deviceId: string) =>
  frame({
    type: 'hello',
    role: 'app',
    device_id: deviceId,
    last_seq: 0,
    visible: true,
    client: { version: '0.0.0', standalone: true, platform: 'test' },
  })

for (const how of ['sign out everywhere', 'sign out'] as const) {
  it(`${how} landing between the socket upgrade and its hello: the hello must be refused`, async () => {
    const core = authState(relay.services).core
    const { key, token } = await signIn('cred-1')
    ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`, {
      headers: { Cookie: `${COOKIE_NAME}=${token}`, Origin: 'https://relay.example.com' },
    })
    const got: Array<Record<string, unknown>> = []
    let closed: number | null = null
    ws.on('message', (d) => got.push(JSON.parse(d.toString())))
    ws.on('close', (c) => {
      closed = c
    })
    await new Promise<void>((r, j) => {
      ws?.once('open', () => r())
      ws?.once('error', j)
    })
    // the sign-out lands now (what /api/auth/logout-all and /api/auth/logout do)
    if (how === 'sign out everywhere') core.signOutEverywhere()
    else core.deleteSession(core.db.prepare('select id from auth_sessions').pluck().get() as string, 'logged_out')
    relay.services.bus.revalidateApps()
    // ...and the app's hello, sent the moment the socket opened, arrives just after
    ws.send(helloOf(key.deviceId))
    await new Promise((r) => setTimeout(r, t(500)))
    const ready = got.find((f) => f.type === 'ready')
    expect(core.db.prepare('select count(*) from auth_sessions').pluck().get()).toBe(0)
    expect(
      Boolean(ready && 'threads' in ready && 'open_cards' in ready),
      'the full owner ready (threads, open cards, config) went to a signed-out socket',
    ).toBe(false)
    expect(ready, `signed-out socket got ready: ${JSON.stringify(ready)?.slice(0, 200)}`).toBeUndefined()
    expect(closed).toBe(4401)
  })
}

// #2320: the same connection over HTTPS. Its id is no second key: every request needs the session that opened the link.
it('a link over HTTPS answers only its own session, takes a batch once, gives `ready` alone first, and ends at the sign-out', async () => {
  const core = authState(relay.services).core
  const { key, token } = await signIn('cred-1')
  const sessionId = core.db.prepare('select id from auth_sessions').pluck().get() as string
  const other = await signIn('cred-2')
  const post = (path: string, body: object, cookie: string | null = token, origin = 'https://relay.example.com') =>
    fetch(`http://127.0.0.1:${relay.port}/api/link${path}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'X-Talos-CSRF': '1',
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: `${COOKIE_NAME}=${cookie}` } : {}),
      },
      body: JSON.stringify(body),
    })
  const { id } = (await (await post('', {})).json()) as { id: string }
  const batch = { id, n: 1, frames: [helloOf(key.deviceId), frame({ type: 'ping', nonce: 'abcdefghijkl' })] }
  for (const [path, body] of [
    ['/send', batch],
    ['/poll', { id, n: 1 }],
  ] as const) {
    expect((await post(path, body, other.token)).status).toBe(404)
    expect((await post(path, body, null)).status).toBe(401)
    expect((await post(path, body, token, 'https://evil.example.com')).status).toBe(403)
  }
  for (let i = 0; i < 2; i++) expect((await post('/send', batch)).status).toBe(204) // the second as after a lost answer
  await new Promise((r) => setTimeout(r, t(200)))
  type Answer = { frames: string[]; close?: { code: number } }
  const poll = async (n: number) => (await (await post('/poll', { id, n })).json()) as Answer
  const types = (a: Answer) => a.frames.map((f) => (JSON.parse(f) as { type: string }).type)
  expect(types(await poll(1))).toEqual(['ready'])
  const rest = types(await poll(2))
  expect(rest.filter((x) => x === 'pong')).toHaveLength(1)
  expect(rest).not.toContain('ready')
  const waiting = poll(3)
  await new Promise((r) => setTimeout(r, t(200)))
  core.deleteSession(sessionId, 'logged_out')
  relay.services.bus.revalidateApps()
  expect((await waiting).close?.code).toBe(4401)
  expect((await post('/poll', { id, n: 4 })).status).toBe(401)
})

it("a phone's widget key reads and ticks lists, opens nothing else, and ends with the sign-in or the phone's removal", async () => {
  const id = 'wd_01JBF3V7Q8K2M4N6P8R0S2T4AB'
  const at = '2026-11-01T18:00:00.000Z'
  const items = [{ text: 'Passport', done: false }]
  const widget = { id, title: 'Packing', elements: [{ type: 'list' as const, items }], thread_id: 'general' }
  onWidgetState(relay.services, { ids: [id], widget: { ...widget, created_at: at, updated_at: at } })
  const { db } = relay.services
  expect(String(db.prepare('select sealed from core_widgets').pluck().get())).not.toContain('Passport')
  const ask = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const init = { method, headers: { 'content-type': 'application/json', ...headers } }
    const url = `http://127.0.0.1:${relay.port}${path.replace(/:\w+/g, 'x0')}`
    return fetch(url, { ...init, redirect: 'manual', ...(body ? { body: JSON.stringify(body) } : {}) })
  }
  const mint = async (credential: string) => {
    const { key, token } = await signIn(credential)
    const page = { cookie: `${COOKIE_NAME}=${token}`, origin: 'https://relay.example.com', 'x-talos-csrf': '1' }
    const { secret } = (await (await ask('POST', '/api/widgets/key', page, {})).json()) as { secret: string }
    return { key, page, bearer: { authorization: `Bearer ${secret}` } }
  }
  const phone = await mint('one')
  const other = await mint('two')
  for (const r of ROUTE_LIST.filter(
    (r) => r.auth !== 'widget-key' && r.auth !== 'none' && !/^\/(ws|bridge)$/.test(r.path),
  ))
    expect(
      (await ask(r.method, r.path, phone.bearer, r.method === 'GET' ? undefined : {})).status,
      r.id,
    ).toBeGreaterThan(399)
  const ago = (s: number) => new Date(clock.now() - s * 1000).toISOString()
  const tick = (text: string, s = 0) => ({
    widget_id: id,
    now: ago(0),
    ticks: [{ element: 0, item: 0, text, done: true, at: ago(s) }],
  })
  expect((await ask('POST', '/api/widgets/ticks', phone.bearer, tick('Charger'))).status).toBe(200)
  const waiting = () => db.prepare('select count(*) from core_widget_ticks').pluck().get()
  expect(waiting()).toBe(0) // an item with other words: nothing for the Mac
  for (const s of [60, 30]) await ask('POST', '/api/widgets/ticks', phone.bearer, tick('Passport', s))
  expect(waiting()).toBe(1) // the Mac is away: the newest tick of the item is kept for it
  const read = async (b: Record<string, string>) => (await ask('GET', '/api/widgets', b)).status
  expect(await (await ask('GET', '/api/widgets', other.bearer)).text()).toContain('"done":true')
  const changed = { ...widget, elements: [{ type: 'list' as const, items: [{ ...items[0]!, at: ago(10) }] }] }
  onWidgetState(relay.services, { ids: [id], widget: { ...changed, created_at: at, updated_at: ago(10) } })
  expect(waiting()).toBe(0) // the Mac's own change is newer than that tick
  expect(await (await ask('GET', '/api/widgets', other.bearer)).text()).toContain('"done":false')
  await ask('POST', '/api/auth/logout', phone.page)
  authState(relay.services).core.revokeDevice(other.key.deviceId)
  expect([await read(phone.bearer), await read(other.bearer)]).toEqual([401, 401])
})
