// A card approved from its notification with the phone's certified act-device key, on the Mac: the real Bridge behind the
// testkit's FakeRelay. The relay is not trusted: the certificate is checked again under the key this Mac pinned.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type ActBodyT,
  type CardT,
  cardNotice,
  createDeviceKey,
  createPhoneKeys,
  NATIVE_ACT_DEVICE_FEATURE,
  newUlid,
  shownHash,
  signActDeviceCert,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { bridgeFeatures } from '../src/handshake.ts'
import { eventually, HARNESS_START_MS, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness
afterEach(async () => h?.stop())

const LONG = HARNESS_START_MS + t(30_000)

async function makeCard(extra: Record<string, unknown> = {}): Promise<CardT> {
  const res = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'email',
    title: 'Send the weekly note',
    summary: 'To the whole team',
    destination: [{ label: 'To', value: 'alex@example.com' }],
    primary_label: 'Send',
    kill_label: 'Do not send',
    risk: 'high',
    origin: 'chat',
    body: 'Here is the week.',
    ...extra,
  })
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1]
  return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}

/** The phone: a notification grant, an enclave key (a software one here) and its certificate. */
async function enrolled() {
  const dev = h.app.device
  const keys = await createPhoneKeys()
  const enclave = await createPhoneKeys()
  const now = Date.now()
  const grant = await signNativeGrant({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    encPub: keys.encPub,
    actPub: keys.actPub,
    nowMs: now,
    scopes: ['reply'],
  })
  const cert = await signActDeviceCert({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    actPub: enclave.actPub,
    nowMs: now,
  })
  /** One press of Approve on the notification that showed `card`'s words. */
  const press = async (card: CardT, over: { cert?: typeof cert; shown?: string; id?: string } = {}) => {
    const body: ActBodyT = {
      a: 'approve',
      shown_v: '3',
      card_id: card.id,
      payload_hash: card.payload_hash,
      shown: over.shown ?? shownHash(cardNotice(card).text, 'General'),
    }
    const frame = await signNativeAct({
      deviceId: dev.deviceId,
      id: over.id ?? newUlid(),
      ts: new Date().toISOString(),
      grant,
      cert: over.cert ?? cert,
      body,
      actPrivateKey: enclave.act.privateKey,
    })
    return { ...frame, relay: { seq: 1, received_at: new Date().toISOString() } }
  }
  return { dev, cert, enclave, press }
}

const errorFor = async (id: string) =>
  await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })

test('the bridge says in its hello that it checks act-device certificates', () => {
  expect(bridgeFeatures({})).toContain(NATIVE_ACT_DEVICE_FEATURE)
})

describe('Approve with the act-device key, checked again on the Mac', () => {
  test(
    'a high-risk email card is approved once: one note to the agent, the replay is silent, a second tap is refused',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const phone = await enrolled()
      const f = await phone.press(card)
      h.relay.sendToBridge(f, { durable: true })
      await h.waitNotes(1)
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
      expect(h.bridge.ctx.store.seenOutcome(f.id)).toBe('ok')
      h.relay.sendToBridge(f, { durable: true })
      const again = await phone.press(card)
      h.relay.sendToBridge(again, { durable: true })
      expect((await errorFor(again.id)).code).toBe('card_not_pending')
      expect(h.notes).toHaveLength(1)
    },
    LONG,
  )

  for (const [name, extra] of [
    ['a decision card', { kind: 'decision', destination: [] }],
    ['a card too long to show whole', { body: 'A long paragraph. '.repeat(200) }],
    ['a purchase', { kind: 'purchase' }],
    ['a deploy', { kind: 'deploy' }],
    ['a publish', { kind: 'publish' }],
    ['a message', { kind: 'message' }],
  ] as const) {
    test(
      `approves ${name}`,
      async () => {
        h = await startHarness()
        const card = await makeCard(extra)
        const phone = await enrolled()
        h.relay.sendToBridge(await phone.press(card), { durable: true })
        await h.waitNotes(1)
        expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
      },
      LONG,
    )
  }

  test(
    'a revoked device is refused and the card stays pending',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const phone = await enrolled()
      const f = await phone.press(card)
      h.bridge.ctx.devices.revoke(phone.dev.deviceId, new Date().toISOString())
      h.relay.sendToBridge(f, { durable: true })
      expect((await errorFor(f.id)).code).toBe('device_not_pinned')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(h.notes).toHaveLength(0)
    },
    LONG,
  )

  test(
    'a certificate the pinned device key did not sign is refused',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const phone = await enrolled()
      const stranger = await createDeviceKey()
      const forged = await signActDeviceCert({
        deviceId: phone.dev.deviceId,
        devicePrivateKey: stranger.privateKey,
        actPub: phone.enclave.actPub,
        nowMs: Date.now(),
      })
      const f = await phone.press(card, { cert: forged })
      h.relay.sendToBridge(f, { durable: true })
      expect((await errorFor(f.id)).code).toBe('sig_invalid')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(h.notes).toHaveLength(0)
    },
    LONG,
  )

  test(
    'words that are not this card’s, and a card that changed, are refused',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      const phone = await enrolled()
      const lied = await phone.press(card, { shown: shownHash('Archive a draft', 'General') })
      h.relay.sendToBridge(lied, { durable: true })
      expect((await errorFor(lied.id)).code).toBe('card_hash_mismatch')
      const changed = await phone.press({ ...card, payload_hash: `sha256:${'0'.repeat(64)}` })
      h.relay.sendToBridge(changed, { durable: true })
      expect((await errorFor(changed.id)).code).toBe('card_hash_mismatch')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(h.notes).toHaveLength(0)
    },
    LONG,
  )

  test(
    'a card that carries talos-app commands still needs the tap in the app',
    async () => {
      h = await startHarness()
      const card = await makeCard({ kind: 'generic', destination: [], cli: [['devices', 'list']] })
      expect(card.fields.some((f) => f.key === 'talos_cli')).toBe(true)
      const phone = await enrolled()
      const f = await phone.press(card)
      h.relay.sendToBridge(f, { durable: true })
      expect((await errorFor(f.id)).code).toBe('open_in_app')
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      await eventually(() => expect(h.notes).toHaveLength(0))
    },
    LONG,
  )
})
