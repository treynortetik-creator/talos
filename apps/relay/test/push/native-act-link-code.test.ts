// Approve from a notification whose card text contains `talos-link:`.
import {
  createDeviceKey,
  createPhoneKeys,
  NATIVE_ACT_FEATURE,
  newUlid,
  openPush,
  shownHash,
  signNativeAct,
  signNativeGrant,
  signOwnerFrame,
} from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'

vi.setConfig({ testTimeout: t(30_000) })
const key = testKey()
let relay: TestRelay | null = null
let fake: FakeApns | null = null
afterEach(async () => {
  await relay?.stop()
  await fake?.close()
})

/** Sends a card with this body to a phone that holds a grant; `approve` signs over the words the notification showed, or over `words`. */
async function pushed(text: string) {
  fake = await startFakeApns(key.publicKey)
  const clock = fakeClock(new Date().toISOString())
  const u = fake.url
  relay = await startTestRelay({
    clock,
    env: {
      APNS_KEY_ID: 'KEYID12345',
      APNS_TEAM_ID: 'TEAMID1234',
      APNS_KEY_P8: key.p8,
      APNS_BUNDLE_ID: 'com.example.talos',
    },
    apnsAuthority: () => u,
  })
  const r = relay
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  const phone = await createPhoneKeys()
  const H = { 'X-Test-Session': dev.deviceId, Origin: ORIGIN, 'X-Talos-CSRF': '1', 'content-type': 'application/json' }
  const post = (path: string, body: unknown, h: Record<string, string> = H) =>
    fetch(`${r.httpBase}${path}`, { method: 'POST', headers: h, body: JSON.stringify(body) })
  const reg = await signOwnerFrame(
    {
      v: 1,
      type: 'push.apns',
      op: 'register',
      device_id: dev.deviceId,
      token: 'a'.repeat(64),
      env: 'sandbox',
      ts: new Date(clock.now()).toISOString(),
      nonce: `n${newUlid().toLowerCase()}`,
    },
    dev.privateKey,
  )
  expect((await post('/api/push/apns', reg)).status).toBe(204)
  const grant = await signNativeGrant({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    encPub: phone.encPub,
    actPub: phone.actPub,
    nowMs: clock.now(),
  })
  expect((await post('/api/push/grant', grant)).status).toBe(204)
  const bridge = await kit(r)
    .bridge({
      pinnedDevices: { [dev.deviceId]: dev.publicJwk },
      consume: 'manual',
      verifyOwner: false,
      features: [NATIVE_ACT_FEATURE],
    })
    .connect()
  const card = bridge.createCard({
    thread_id: 'general',
    title: 'Save the link code',
    summary: 'Writes it to notes',
    body: text,
  })
  await waitFor(() => fake!.requests.length >= 1, 8000, 'a push')
  const talos = fake.requests[0]!.body.talos as { enc?: unknown; card_id?: string }
  const opened = await openPush({
    envelope: talos.enc,
    encPrivate: phone.enc.privateKey,
    deviceId: dev.deviceId,
    kind: 'card',
    cardId: talos.card_id,
  })
  const approve = async (words = opened!.b) => {
    // The phone signs the hash of what it displayed: the sealed body and subtitle (RichPush.swift deliver()).
    const frame = await signNativeAct({
      deviceId: dev.deviceId,
      id: newUlid(),
      ts: new Date(clock.now()).toISOString(),
      grant,
      body: {
        a: 'approve',
        shown_v: '3',
        card_id: card.id,
        payload_hash: card.payload_hash,
        shown: shownHash(words, opened!.s ?? ''),
      },
      actPrivateKey: phone.act.privateKey,
    })
    const res = await post('/api/native/act', frame, { 'content-type': 'application/json' })
    return { status: res.status, body: (await res.json()) as { error?: string; message?: string } }
  }
  return { opened: opened!, card, approve, state: () => r.runtime.store.getCard(card.id)?.state }
}

it('Approve signed over exactly what the notification showed is accepted when the card mentions a talos-link code', async () => {
  const p = await pushed('Code: talos-link:abc123def456')
  expect(p.opened.c).toBe(p.card.id) // the notification offers Approve for this card
  expect(p.opened.b).toContain('talos-link:abc123def456') // and shows every word of it
  expect(await p.approve()).toEqual({ status: 200, body: { ok: true, duplicate: false } })
})

it('a notification an older relay sealed, with that word hidden, is refused plainly and the card stays open', async () => {
  const p = await pushed('Code: talos-link:abc123def456')
  const res = await p.approve(p.opened.b.replace('abc123def456', '[redacted]'))
  expect(res.status).toBe(409)
  expect(res.body.error).toBe('card_hash_mismatch')
  expect(res.body.message).toMatch(/Open it in the app\./)
  expect(p.state()).toBe('pending')
})

it.each([
  `Code: talos-link:relay.example.com/cn_${'A'.repeat(22)}/${'B'.repeat(43)}`,
  'Run: talos-link:;rm$IFS-rf$IFS/home/alex/work',
])('a card with hidden words offers no Approve and refuses one: %s', async (text) => {
  const p = await pushed(text)
  expect(p.opened.b).toContain('talos-link:[redacted]')
  expect(p.opened.c).toBeUndefined()
  expect((await p.approve()).body.error).toBe('open_in_app')
  expect(p.state()).toBe('pending')
})
