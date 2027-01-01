import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CardT,
  CONFIG_PROPOSE_FEATURE,
  cardNotice,
  createPhoneKeys,
  newUlid,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { isPermissionModeCard, PERMISSION_MODE_REQUEST_FILE } from '../src/permission-mode.ts'
import { OWNER_HOST_TEST } from '../src/platform.ts'
import { noteOutsideText, SETTINGS_LOCKED } from '../src/trust.ts'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness start, the card, the answer) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  OWNER_HOST_TEST.host = 'mac'
  await h?.stop()
  h = undefined
})

async function start() {
  h = await startHarness({ relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] } })
  return h
}

const thread = () => (h as Harness).bridge.ctx.config.config.default_thread
const call = async (args: Record<string, unknown>) => {
  const r = await (h as Harness).bridge.callTool('permission_mode', { thread_id: thread(), ...args })
  return { error: r.isError === true, text: r.content[0]?.text ?? '' }
}
const reqPath = () => join((h as Harness).home, PERMISSION_MODE_REQUEST_FILE)
const readReq = () => JSON.parse(readFileSync(reqPath(), 'utf8')) as Record<string, unknown>
/** The owner said something in the thread (his own words). */
async function ownerAsks(text = 'switch yourself to ask me') {
  const x = h as Harness
  await x.app.sendMessage(thread(), text)
  await waitFor(
    () => x.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 9).length >= 1,
    5000,
    'the owner row',
  )
  await x.waitNotes(1)
}
const cards = () =>
  (h as Harness).relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
    .map((f) => f.raw.card as CardT)
    .filter(isPermissionModeCard)
const updates = (id: string) =>
  (h as Harness).relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.update' && f.raw.card_id === id)
    .map((f) => f.raw as { state?: string; result?: { ok: boolean; text: string } })
const ended = (id: string, state: 'done' | 'failed') => updates(id).find((u) => u.state === state)

describe('a stricter change needs no ask; a looser one needs the owner’s words', () => {
  test(
    'ask, with no owner words: the request file is written in the exact shape the Mac parses, mode 0600',
    async () => {
      await start()
      const r = await call({ mode: 'ask' })
      expect(r.error, r.text).toBe(false)
      const req = readReq()
      expect(req.v).toBe(1)
      expect(req.action).toBe('set_permission_mode')
      expect(req.mode).toBe('ask')
      expect(String(req.control_id)).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
      expect(lstatSync(reqPath()).mode & 0o777).toBe(0o600)
      expect(cards()).toHaveLength(0)
    },
    t(85_000),
  )

  for (const mode of ['auto', 'bypass'] as const) {
    test(
      `${mode}, the owner asked and no outside text since: written straight away`,
      async () => {
        await start()
        await ownerAsks()
        const r = await call({ mode })
        expect(r.error, r.text).toBe(false)
        expect(readReq().mode).toBe(mode)
        expect(cards()).toHaveLength(0)
      },
      t(100_000),
    )
  }
})

test(
  'the owner turns Lock on between the card and his Allow: the card fails in words and nothing is written',
  async () => {
    await start()
    await call({ mode: 'bypass' })
    await eventually(() => expect(cards()).toHaveLength(1))
    const card = cards()[0] as CardT
    const ctx = (h as Harness).bridge.ctx
    ctx.config.applyPatch(ctx.config.config.rev, { settings_lock: true }, Date.now())
    await (h as Harness).app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() => expect(ended(card.id, 'failed')).toBeDefined())
    expect(ended(card.id, 'failed')?.result?.ok).toBe(false)
    expect(ended(card.id, 'failed')?.result?.text).toContain(SETTINGS_LOCKED)
    expect(existsSync(reqPath())).toBe(false)
  },
  t(105_000),
)

describe('the quiet test covers every thread, not only the one the agent names', () => {
  for (const mode of ['auto', 'bypass'] as const) {
    test(
      `${mode}: outside text lands in another thread after the owner spoke in the named one: a card, nothing written`,
      async () => {
        await start()
        await ownerAsks() // in the default thread
        noteOutsideText((h as Harness).bridge.ctx, { meta: { thread_id: 'inbox', trust: 'external' } })
        const r = await call({ mode })
        expect(r.error).toBe(true)
        expect(existsSync(reqPath())).toBe(false)
        await eventually(() => expect(cards()).toHaveLength(1))
      },
      t(110_000),
    )
  }
})

test(
  'an Approve tapped from a notification is refused, the card stays pending and nothing is written',
  async () => {
    await start()
    await call({ mode: 'bypass' })
    await eventually(() => expect(cards()).toHaveLength(1))
    const card = cards()[0] as CardT
    const x = h as Harness
    const dev = x.app.device
    const keys = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: dev.deviceId,
      devicePrivateKey: dev.privateKey,
      encPub: keys.encPub,
      actPub: keys.actPub,
      nowMs: Date.now(),
    })
    const id = newUlid()
    const now = Date.now()
    const frame = await signNativeAct({
      deviceId: dev.deviceId,
      id,
      ts: new Date(now).toISOString(),
      grant,
      body: {
        a: 'approve',
        shown_v: '3',
        card_id: card.id,
        payload_hash: card.payload_hash,
        shown: shownHash(cardNotice(card).text, 'General'),
      },
      actPrivateKey: keys.act.privateKey,
    })
    x.relay.sendToBridge({ ...frame, relay: { seq: 1, received_at: new Date(now).toISOString() } }, { durable: true })
    const err = await x.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })
    expect(err.code).toBe('open_in_app')
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    expect(existsSync(reqPath())).toBe(false)
  },
  t(100_000),
)

test(
  'a request the Mac has not taken yet is never written over',
  async () => {
    await start()
    writeFileSync(reqPath(), '{"v":1,"unhandled":true}')
    const before = readFileSync(reqPath(), 'utf8')
    const r = await call({ mode: 'ask' })
    expect(r.error).toBe(true)
    expect(readFileSync(reqPath(), 'utf8')).toBe(before)
  },
  t(85_000),
)
test('flag:TALOS_APP_MAIN_BYPASS_ALLOWED rechecks SDK bypass when signed approval arrives', async () => {
  h = await startHarness({
    env: { TALOS_APP_MAIN_RUNTIME: 'sdk', TALOS_APP_MAIN_BYPASS_ALLOWED: '1' },
    relay: { relayFeatures: [CONFIG_PROPOSE_FEATURE] },
  })
  await call({ mode: 'bypass' })
  await eventually(() => expect(cards()).toHaveLength(1))
  const card = cards()[0]!
  Object.assign(h.bridge.ctx.env, { mainBypassAllowed: false })
  await h.app.resolveCard(card, 'primary', card.payload_hash)
  await eventually(() => expect(updates(card.id).some((u) => u.state === 'failed' || u.state === 'done')).toBe(true))
  expect(ended(card.id, 'failed')?.result?.text).toMatch(/has to start with Bypass all/)
  expect(existsSync(join(h.home, 'sdk-host-requests/.main-permission'))).toBe(false)
})

for (const sameRuntime of [true, false]) {
  test(`signed Auto approval ${sameRuntime ? 'reaches the SDK query request' : 'explains that Main changed runtimes'}`, async () => {
    h = await startHarness({
      env: { TALOS_APP_MAIN_RUNTIME: 'sdk' },
      relay: { relayFeatures: [CONFIG_PROPOSE_FEATURE] },
    })
    await call({ mode: 'auto' })
    await eventually(() => expect(cards()).toHaveLength(1))
    const card = cards()[0]!
    const path = join(h.home, 'sdk-host-requests/.main-permission')
    h.bridge.ctx.env.mainSdk = sameRuntime
    await h.app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() => expect(updates(card.id).some((u) => u.state === 'failed' || u.state === 'done')).toBe(true))
    if (sameRuntime) {
      expect(ended(card.id, 'done')).toBeDefined()
      expect(JSON.parse(readFileSync(path, 'utf8')).mode).toBe('auto')
    } else {
      expect(ended(card.id, 'failed')).toBeDefined()
      expect(existsSync(path)).toBe(false)
    }
    expect(existsSync(reqPath())).toBe(false)
  })
}
