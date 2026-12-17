// Hunt: a socket whose upgrade passed the session check but whose hello arrives AFTER "sign out everywhere" (or sign-out)
// is not closed by that sign-out's revalidateApps (it skips sockets that have not said hello), and the hello path never
// re-checks the session: the signed-out device gets the full `ready`, its catch-up and live frames until the next ping.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, generateBridgeKey } from '@talos-app/protocol'
import { type FakeClock, fakeClock, t } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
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

for (const how of ['sign out everywhere', 'sign out'] as const) {
  it(`${how} landing between the socket upgrade and its hello: the hello must be refused`, async () => {
    const core = authState(relay.services).core
    const key = await createDeviceKey()
    core.addCredential({ credentialId: 'cred-1', publicKey: new Uint8Array([1]), counter: 0, deviceName: 'p' })
    core.upsertDevice({
      id: key.deviceId as never,
      name: 'Phone',
      pubkeyJwk: key.publicJwk,
      credentialId: 'cred-1',
      binding: 'b',
      codeId: 'c1',
    })
    core.setPinned(key.deviceId, true)
    const token = core.createSession('cred-1', key.deviceId)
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
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'hello',
        id: '01J00000000000000000000000',
        ts: new Date(clock.now()).toISOString(),
        role: 'app',
        device_id: key.deviceId,
        last_seq: 0,
        visible: true,
        client: { version: '0.0.0', standalone: true, platform: 'test' },
      }),
    )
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
