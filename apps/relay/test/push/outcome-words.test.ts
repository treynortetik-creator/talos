// A turn-end reply says how the turn ended (owner roadmap #2): Apple's alert reads "Done in General" (never a word of the reply), and
// the copy sealed to the phone reads "Done: {first line}". No outcome is today's push, byte for byte. Real relay store, real
// CorePush, real APNs sender against the fake Apple, a real grant and the reference phone opening the seal.
import {
  type AgentConfigT,
  createDeviceKey,
  createPhoneKeys,
  type DeviceKey,
  openPush,
  type PushIntent,
  type RichContentT,
  signNativeGrant,
} from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { CorePush, NoopTransport } from '../../src/core/push.ts'
import { type ApnsSender, createApnsSender } from '../../src/core/push-apns.ts'
import type { Logger, RichPushInput } from '../../src/services.ts'
import { startTestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'
import { startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(30_000) })

const TOKEN = 'b'.repeat(64)
const CANARY = 'canary-zebra-umbrella-7731'
const key = testKey()
const APNS = { keyId: 'KEYID12345', teamId: 'TEAMID1234', keyP8: key.p8, bundleId: 'com.example.talos' }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of cleanups.splice(0).reverse()) await c()
})

function recordingLog(lines: string[]): Logger {
  const rec = (...a: unknown[]) => void lines.push(JSON.stringify(a))
  return {
    debug: rec,
    info: rec,
    warn: rec,
    error: rec,
    child() {
      return this
    },
  } as Logger
}

/** One phone with a token and a grant; every push it gets is opened with its own key. */
async function pipeline() {
  const fake = await startFakeApns(key.publicKey)
  cleanups.push(() => fake.close())
  const clock = fakeClock(new Date().toISOString())
  const lines: string[] = []
  const log = recordingLog(lines)
  const r = await startTestRelay({ clock, log, env: {} })
  cleanups.push(() => r.stop())
  const dev: DeviceKey = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  r.runtime.store.putPushDevice({ deviceId: dev.deviceId, token: TOKEN, env: 'sandbox' })
  const phone = await createPhoneKeys()
  const grant = await signNativeGrant({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    encPub: phone.encPub,
    actPub: phone.actPub,
    nowMs: clock.now(),
  })
  r.runtime.store.putNativeGrant({
    deviceId: dev.deviceId,
    encPub: phone.encPub,
    actPub: phone.actPub,
    grantJson: JSON.stringify(grant),
    exp: Date.parse(grant.exp),
  })
  const sender = createApnsSender({
    collapseKey: 'relay-one',
    config: APNS,
    clock,
    log,
    authority: () => fake.url,
  }) as ApnsSender
  cleanups.push(() => sender.close())
  const cfg = DEFAULT_AGENT_CONFIG as AgentConfigT
  const push = new CorePush({
    store: r.runtime.store,
    clock,
    log,
    transport: new NoopTransport(),
    config: () => cfg,
    apns: sender,
  })
  /** Sends one push and returns what Apple got and what the phone opens. */
  const send = async (intent: PushIntent, rich?: RichPushInput) => {
    const before = fake.requests.length
    await push.notify(intent, { force: true, ...(rich ? { rich } : {}) })
    const req = fake.requests[before]
    if (!req) throw new Error('nothing reached the fake APNs')
    const talos = req.body.talos as { kind: string; card_id?: string; enc?: unknown }
    const sealed: RichContentT | null = talos.enc
      ? await openPush({
          envelope: talos.enc,
          encPrivate: phone.enc.privateKey,
          deviceId: dev.deviceId,
          kind: talos.kind,
          cardId: talos.card_id,
        })
      : null
    const aps = req.body.aps as { alert: { title: string; body: string }; category: string }
    return { req, aps, sealed }
  }
  return { send, lines, fake }
}

const TEXT = `\n  The report   is ready ${CANARY}.\nIt has three parts.`

describe('a turn-end reply says how the turn ended', () => {
  it('each outcome has its word in Apple’s alert and in the sealed body; the thread line is today’s', async () => {
    const p = await pipeline()
    for (const [outcome, word] of [
      ['done', 'Done'],
      ['needs_you', 'Needs you'],
      ['failed', 'Failed'],
    ] as const) {
      const { aps, sealed } = await p.send({ template: 'reply', thread_id: 'general', outcome }, { text: TEXT })
      expect(aps.alert.body).toBe(`${word} in General`)
      expect(sealed?.b).toBe(`${word}: The report is ready ${CANARY}.`)
      expect(sealed?.s).toBe('General')
      expect(aps.category).toBe('TALOS_OPEN')
    }
    const other = await p.send({ template: 'reply', thread_id: 'ops_room_x', outcome: 'done' }, { text: TEXT })
    expect(other.aps.alert.body).toBe('Done in a thread')
  })

  it('the reply’s words never reach Apple’s request or a relay log line, only the seal', async () => {
    const p = await pipeline()
    for (const outcome of ['done', 'needs_you', 'failed', undefined] as const) {
      const { req, sealed } = await p.send(
        { template: 'reply', thread_id: 'general', ...(outcome ? { outcome } : {}) },
        { text: TEXT },
      )
      expect(req.rawBody).not.toContain(CANARY)
      expect(sealed?.b).toContain(CANARY) // control: the words did travel, sealed
    }
    expect(p.lines.length).toBeGreaterThan(0)
    for (const l of p.lines) expect(l).not.toContain(CANARY)
  })

  it('a key in the first line is redacted in the sealed body', async () => {
    const p = await pipeline()
    const { sealed } = await p.send(
      { template: 'reply', thread_id: 'general', outcome: 'failed' },
      { text: 'the run used sk' + '-ant-api03-EXAMPLEEXAMPLE and stopped' },
    )
    expect(sealed?.b).toBe('Failed: the run used [redacted] and stopped')
  })
})

describe('the outcome on a bridge reply frame', () => {
  it('a reply’s outcome reaches the push; on a settings notice, or a word this relay does not know, it is dropped', async () => {
    const r = await startTestRelay({ clock: fakeClock(new Date().toISOString()) })
    cleanups.push(() => r.stop())
    const seen: PushIntent[] = []
    vi.spyOn(r.runtime.push, 'notify').mockImplementation(async (intent) => {
      seen.push(intent)
      return null
    })
    const bridge = await kit(r).bridge().connect()
    bridge.reply('general', 'one', { outcome: 'failed' })
    bridge.reply('general', 'two', { outcome: 'done', settings_changed: true })
    bridge.reply('general', 'three', { outcome: 'paused' })
    bridge.reply('general', 'four')
    await waitFor(() => seen.length >= 4, 10_000, 'four pushes')
    expect(seen.map((i) => [i.template, i.outcome])).toEqual([
      ['reply', 'failed'],
      ['settings_changed', undefined],
      ['reply', undefined],
      ['reply', undefined],
    ])
  })
})

describe('R1-1 an outcome this relay cannot read', () => {
  it('a 33-character word, a number or an object: the reply is still stored and shown, and pushed with today’s words', async () => {
    const r = await startTestRelay({ clock: fakeClock(new Date().toISOString()) })
    cleanups.push(() => r.stop())
    const seen: PushIntent[] = []
    vi.spyOn(r.runtime.push, 'notify').mockImplementation(async (intent) => {
      seen.push(intent)
      return null
    })
    const k = kit(r)
    const app = await k.connectedApp({ visible: true })
    const bridge = await k.bridge().connect()
    const odd = ['x'.repeat(33), 7, { word: 'done' }]
    for (const outcome of odd) bridge.reply('general', 'still here', { outcome })
    for (let i = 0; i < odd.length; i++) await app.expectFrame('reply')
    await waitFor(() => seen.length >= odd.length, 10_000, 'the pushes')
    expect(seen.map((i) => [i.template, i.outcome])).toEqual(odd.map(() => ['reply', undefined]))
  })
})
