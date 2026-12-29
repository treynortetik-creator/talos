import {
  type ActBodyT,
  type CardT,
  CLI_FIELD_KEY,
  cardNotice,
  checkNativeAct,
  composePermissionCard,
  createDeviceKey,
  createPhoneKeys,
  type DeviceKey,
  type MessageT,
  NATIVE_ACT_DEVICE_FEATURE,
  NATIVE_ACT_FEATURE,
  newUlid,
  openPush,
  shownHash,
  signActDeviceCert,
  signNativeAct,
  signNativeGrant,
  signNativeGrantRevoke,
  signOwnerFrame,
} from '@talos-app/protocol'
import { fakeClock, t as testMs, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { actDevice } from '../../src/core/act-device-store.ts'
import { ORIGIN, startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'
import { type FakeApns, startFakeApns, testKey } from '../helpers/fake-apns.ts'
import { startRealRelay } from '../review/real-relay.ts'

vi.setConfig({ testTimeout: testMs(80_000) })

const DAY = 86_400_000
const TOKEN = 'a'.repeat(64)
const key = testKey()
const APNS_ENV = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_KEY_P8: key.p8,
  APNS_BUNDLE_ID: 'com.example.talos',
}

let relay: TestRelay | null = null
let fake: FakeApns | null = null
afterEach(async () => {
  await relay?.stop()
  await fake?.close()
  relay = null
  fake = null
})

async function world() {
  fake = await startFakeApns(key.publicKey)
  const clock = fakeClock(new Date().toISOString())
  const u = fake.url
  relay = await startTestRelay({ clock, env: APNS_ENV, apnsAuthority: () => u })
  const r = relay
  const dev = await createDeviceKey()
  r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(dev.deviceId, 'phone', JSON.stringify(dev.publicJwk), 'b', Date.now())
  const phone = await createPhoneKeys()
  const k = kit(r)
  return { r, clock, dev, phone, k, fake }
}
type World = Awaited<ReturnType<typeof world>>

const sessionHeaders = (deviceId: string) => ({
  'X-Test-Session': deviceId,
  Origin: ORIGIN,
  'X-Talos-CSRF': '1',
  'content-type': 'application/json',
})
const postJson = (w: World, path: string, body: unknown, headers: Record<string, string>) =>
  fetch(`${w.r.httpBase}${path}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

async function registerToken(w: World, who: { deviceId: string; privateKey: CryptoKey } = w.dev, token = TOKEN) {
  const body = await signOwnerFrame(
    {
      v: 1,
      type: 'push.apns',
      op: 'register',
      device_id: who.deviceId,
      token,
      env: 'sandbox',
      ts: new Date(w.clock.now()).toISOString(),
      nonce: `n${newUlid().toLowerCase()}`,
    },
    who.privateKey,
  )
  expect((await postJson(w, '/api/push/apns', body, sessionHeaders(who.deviceId))).status).toBe(204)
}

async function grantBody(w: World, over: { ttlMs?: number; scopes?: string[] } = {}) {
  return signNativeGrant({
    deviceId: w.dev.deviceId,
    devicePrivateKey: w.dev.privateKey,
    encPub: w.phone.encPub,
    actPub: w.phone.actPub,
    nowMs: w.clock.now(),
    ...over,
  })
}
async function registerGrant(w: World, over: { ttlMs?: number; scopes?: string[] } = {}) {
  const grant = await grantBody(w, over)
  const res = await postJson(w, '/api/push/grant', grant, sessionHeaders(w.dev.deviceId))
  expect(res.status).toBe(204)
  return grant
}

/** What the phone's background process posts: no cookie, no CSRF, no session. */
async function tapBody(
  w: World,
  grant: Record<string, unknown> & { osig: string },
  body: ActBodyT,
  over: { id?: string; ts?: number } = {},
) {
  return signNativeAct({
    deviceId: w.dev.deviceId,
    id: over.id ?? newUlid(),
    ts: new Date(over.ts ?? w.clock.now()).toISOString(),
    grant,
    body,
    actPrivateKey: w.phone.act.privateKey,
  })
}
const sendTap = (w: World, frame: unknown) =>
  fetch(`${w.r.httpBase}/api/native/act`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(frame),
  })

const cardInput = {
  thread_id: 'general',
  title: 'Archive old drafts',
  summary: 'Moves 12 drafts',
  body: 'Folder: Drafts',
}
const approveBody = (card: CardT, shown = shownHash(cardNotice(card).text, 'General')): ActBodyT => ({
  a: 'approve',
  shown_v: '3',
  card_id: card.id,
  payload_hash: card.payload_hash,
  shown,
})

async function bridgeFor(w: World, features: string[] = [NATIVE_ACT_FEATURE]) {
  return w.k
    .bridge({ pinnedDevices: { [w.dev.deviceId]: w.dev.publicJwk }, consume: 'manual', verifyOwner: false, features })
    .connect()
}
const outboxRows = (w: World) =>
  (w.r.relay.services.db.prepare('select count(*) n from core_outbox').get() as { n: number }).n
const eventRows = (w: World, type: string) =>
  (w.r.relay.services.db.prepare('select count(*) n from core_events where type = ?').get(type) as { n: number }).n

it("refuses another device's grant, replay and tampering", async () => {
  const w = await world()
  const grant = await grantBody(w)
  const other = await createDeviceKey()
  w.r.relay.services.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
    )
    .run(other.deviceId, 'other', JSON.stringify(other.publicJwk), 'b', Date.now())
  expect((await postJson(w, '/api/push/grant', grant, sessionHeaders(other.deviceId))).status).toBe(403)
  expect(
    (await postJson(w, '/api/push/grant', { ...grant, act_pub: w.phone.encPub }, sessionHeaders(w.dev.deviceId)))
      .status,
  ).toBe(401)
  expect((await postJson(w, '/api/push/grant', grant, sessionHeaders(w.dev.deviceId))).status).toBe(204)
  expect((await postJson(w, '/api/push/grant', grant, sessionHeaders(w.dev.deviceId))).status).toBe(409)
})
it('a signed revocation ends the grant and cannot remove a later grant on replay', async () => {
  const w = await world()
  await registerGrant(w)
  const revoke = await signNativeGrantRevoke({
    deviceId: w.dev.deviceId,
    devicePrivateKey: w.dev.privateKey,
    nowMs: w.clock.now(),
  })
  const send = () => postJson(w, '/api/push/grant', revoke, sessionHeaders(w.dev.deviceId))
  expect((await send()).status).toBe(204)
  expect(w.r.runtime.store.nativeGrant(w.dev.deviceId)).toBeNull()
  w.clock.advance(1000)
  await registerGrant(w)
  expect((await send()).status).toBe(409)
  expect(w.r.runtime.store.nativeGrant(w.dev.deviceId)).not.toBeNull()
})
it(
  'carries the card words only inside a seal this phone can open, and accepts a tap over those exact words',
  async () => {
    const w = await world()
    await registerToken(w)
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    const card = bridge.createCard({ ...cardInput, body: 'Code: talos-link:abc123def456' })
    await waitFor(() => w.fake.requests.length >= 1, 8000, 'a push')
    const req = w.fake.requests[0]!
    expect(req.rawBody).not.toContain('Archive old drafts') // Apple sees the fixed template only
    const talos = req.body.talos as { enc?: unknown; card_id?: string }
    const opened = await openPush({
      envelope: talos.enc,
      encPrivate: w.phone.enc.privateKey,
      deviceId: w.dev.deviceId,
      kind: 'card',
      cardId: talos.card_id,
    })
    if (!opened) throw new Error('missing seal')
    expect(opened.c).toBe(card.id)
    expect(opened.b).toContain('talos-link:abc123def456')
    const approve = async (body: string) =>
      sendTap(w, await tapBody(w, grant, approveBody(card, shownHash(body, opened.s))))
    expect((await approve(opened.b.replace('abc123def456', '[redacted]'))).status).toBe(409)
    expect((await sendTap(w, await tapBody(w, grant, approveBody(card, shownHash(opened.b, 'Payroll'))))).status).toBe(
      409,
    )
    expect((await approve(opened.b)).status).toBe(200)
    expect(opened?.s).toBe('General') // the subtitle the phone shows, and signs into `shown`
  },
  testMs(60_000),
)
describe('sign-out and removal through the real routes (real auth, real session cookie)', () => {
  it.each([['/api/auth/logout'], ['/api/auth/logout-all'], ['/api/devices/:id/revoke']])(
    '%s deletes the grant, and the same signed tap that worked a moment ago is refused',
    async (path) => {
      const real = await startRealRelay({ env: APNS_ENV })
      try {
        const o = await real.owner()
        const phone = await createPhoneKeys()
        const grant = await signNativeGrant({
          deviceId: o.device.deviceId,
          devicePrivateKey: o.device.privateKey,
          encPub: phone.encPub,
          actPub: phone.actPub,
          nowMs: Date.now(),
        })
        expect((await real.post('/api/push/grant', grant, o)).status).toBe(204)
        const tapOf = async (text: string) =>
          signNativeAct({
            deviceId: o.device.deviceId,
            id: newUlid(),
            ts: new Date().toISOString(),
            grant,
            body: { a: 'reply', thread_id: 'general', text },
            actPrivateKey: phone.act.privateKey,
          })
        const post = (f: unknown) => real.post('/api/native/act', f, null)
        expect((await post(await tapOf('before'))).status).toBe(200) // the control: the grant works
        const { store } = real.runtime
        store.putPushDevice({ deviceId: o.device.deviceId, token: TOKEN, env: 'sandbox' })
        const keys = { p256dh: 'a', auth: 'b' }
        store.putSub({ endpoint: 'https://fcm.googleapis.com/send/x', keys }, o.device.deviceId)
        expect((await real.post(path.replace(':id', o.device.deviceId), {}, o)).status).toBe(204)
        const after = await post(await tapOf('after'))
        expect(after.status).toBe(401)
        expect(((await after.json()) as { error: string }).error).toBe('bad_signature')
        for (const t of ['core_native_grants', 'core_push_devices', 'core_push_subs'])
          expect(real.relay.services.db.prepare(`select count(*) n from ${t}`).get(), t).toEqual({ n: 0 })
      } finally {
        await real.stop()
      }
    },
  )
})

describe('Reply from a notification', () => {
  it('while the Mac is asleep: answered ok, queued, shown to the app on catch-up, and the Mac later gets it stamped at the tap', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    // the app was open once and then closed (web view gone), so it only knows the seq it last saw
    const before = await w.k.connectedApp({ deviceKey: w.dev as DeviceKey })
    const early = await bridgeFor(w)
    early.reply('general', 'earlier answer')
    await before.expectFrame('reply')
    const seen = before.lastSeq
    await before.close()
    await early.close() // the Mac goes to sleep
    const tappedAt = w.clock.now()
    const frame = await tapBody(w, grant, { a: 'reply', thread_id: 'general', text: 'on my way' })
    const res = await sendTap(w, frame)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, duplicate: false })
    expect(outboxRows(w)).toBe(1)
    expect(w.r.runtime.store.readByThread().general).toBeGreaterThanOrEqual(seen)
    // the owner opens the app (no live socket was open at the tap): the question is in catch-up
    const app = await w.k.connectedApp({ deviceKey: w.dev as DeviceKey, lastSeq: seen })
    const batch = (await app.expectFrame('catchup.batch')).frames as { type: string; message?: MessageT }[]
    const stored = batch.find((f) => f.type === 'message.stored' && f.message?.text === 'on my way')
    expect(stored?.message?.author).toBe('owner')
    expect(stored?.message?.thread_id).toBe('general')

    // 15 minutes later the Mac wakes and gets the same signed bytes, stamped with the time of the tap
    w.clock.advance(15 * 60_000)
    const bridge = await bridgeFor(w)
    const got = await bridge.expectFrame('native.act', (f) => f.id === frame.id, { direction: 'in' })
    expect(Date.parse(got.relay!.received_at)).toBe(tappedAt)
  })
  it('the same tap sent twice at once is queued once', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const frame = await tapBody(w, grant, { a: 'reply', thread_id: 'general', text: 'once' })
    const out = await Promise.all([sendTap(w, frame), sendTap(w, frame)])
    const bodies = (await Promise.all(out.map((r) => r.json()))) as Array<{ duplicate: boolean }>
    expect(bodies.map((b) => b.duplicate).sort()).toEqual([false, true])
    expect(outboxRows(w)).toBe(1)
    expect(eventRows(w, 'native.act')).toBe(1)
    // the same id with other words is a replay, not a second reply
    const forged = await tapBody(w, grant, { a: 'reply', thread_id: 'general', text: 'twice' }, { id: frame.id })
    expect((await sendTap(w, forged)).status).toBe(409)
  })
  it('a failed write leaves nothing behind: no claim, no event, no queue row, and the retry works', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const frame = await tapBody(w, grant, { a: 'reply', thread_id: 'general', text: 'retry me' })
    vi.spyOn(w.r.runtime.store, 'enqueueOutbox').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    expect((await sendTap(w, frame)).status).toBe(500)
    expect(eventRows(w, 'native.act')).toBe(0)
    expect(eventRows(w, 'message.stored')).toBe(0)
    expect(w.r.relay.services.db.prepare('select count(*) n from core_native_acts').get()).toEqual({ n: 0 })
    const retry = await sendTap(w, frame)
    expect(await retry.json()).toEqual({ ok: true, duplicate: false })
    expect(outboxRows(w)).toBe(1)
  })
})

describe('Approve from a notification', () => {
  async function pendingCard(w: World, bridge: Awaited<ReturnType<typeof bridgeFor>>, extra: Partial<CardT> = {}) {
    const card = bridge.createCard({ ...cardInput, ...extra })
    await waitFor(() => w.r.runtime.store.getCard(card.id) !== null, 5000, 'the card at the relay')
    return card
  }

  it('refuses words the relay did not build from this card, a high-risk card, and queues nothing', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    const card = await pendingCard(w, bridge)
    const lie = await sendTap(w, await tapBody(w, grant, approveBody(card, shownHash('Approve archive of old drafts'))))
    expect(lie.status).toBe(409)
    expect(((await lie.json()) as { error: string }).error).toBe('card_hash_mismatch')
    const high = await pendingCard(w, bridge, { risk: 'high', title: 'Pay the invoice' })
    const h = await sendTap(w, await tapBody(w, grant, approveBody(high)))
    expect(((await h.json()) as { error: string }).error).toBe('open_in_app') // approved in the app, never from the lock screen; no passkey since 2026-11-14
    for (const c of [card, high]) expect(w.r.runtime.store.getCard(c.id)?.state).toBe('pending')
    expect(outboxRows(w)).toBe(0)
  })
  it('refuses a generic, low-risk card that names a destination from the notification key', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    const outward = await pendingCard(w, bridge, {
      kind: 'generic',
      risk: 'low',
      title: 'Tidy up',
      destination: [{ label: 'To', value: 'ceo@example.com' }],
    })
    const res = await sendTap(
      w,
      await tapBody(w, grant, approveBody(outward, shownHash(cardNotice(outward).text, 'General'))),
    )
    expect(((await res.json()) as { error: string }).error).toBe('open_in_app')
    expect(w.r.runtime.store.getCard(outward.id)?.state).toBe('pending')
    expect(outboxRows(w)).toBe(0)
  })
  it('refuses to approve a deny-only permission card from a notification', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    const thread = 'general'
    const denyOnly = composePermissionCard({
      request: {
        request_id: 'fghij',
        tool_name: 'Read',
        description: 'Read a file',
        input_preview: '/home/alex/b.txt',
      },
      card_id: `c_${newUlid()}`,
      thread_id: thread,
      now: w.clock.now(),
      repeated: true,
      client_version: '2.1.234',
    })
    bridge.send({ type: 'card.create', card: denyOnly })
    await waitFor(() => w.r.runtime.store.getCard(denyOnly.id) !== null, 5000, 'the card at the relay')
    const res = await sendTap(w, await tapBody(w, grant, approveBody(denyOnly)))
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('open_in_app')
    expect(w.r.runtime.store.getCard(denyOnly.id)?.state).toBe('pending')
    expect(outboxRows(w)).toBe(0)
  })
  it("a second phone cannot approve with the first phone's grant (device and grant must both be the current ones)", async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    const card = await pendingCard(w, bridge)
    const second = await createDeviceKey()
    w.r.relay.services.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 1, 0, ?)',
      )
      .run(second.deviceId, 'second', JSON.stringify(second.publicJwk), 'b', Date.now())
    const frame = await signNativeAct({
      deviceId: second.deviceId,
      id: newUlid(),
      ts: new Date(w.clock.now()).toISOString(),
      grant,
      body: approveBody(card),
      actPrivateKey: w.phone.act.privateKey,
    })
    expect((await sendTap(w, frame)).status).toBe(401)
    expect(w.r.runtime.store.getCard(card.id)?.state).toBe('pending')
  })

  it('when the Mac refuses the tap, the card goes back to pending and the owner can approve again', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    const app = await w.k.connectedApp({ deviceKey: w.dev as DeviceKey })
    const card = await pendingCard(w, bridge)
    const first = await tapBody(w, grant, approveBody(card))
    expect((await sendTap(w, first)).status).toBe(200)
    await bridge.expectFrame('native.act', (f) => f.id === first.id, { direction: 'in' })
    bridge.send({ type: 'error', ref: first.id, code: 'stale', message: 'refused' })
    await app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'pending')
    const again = await sendTap(w, await tapBody(w, grant, approveBody(card)))
    expect(again.status).toBe(200)
  })

  it('a tap that never reaches the Mac puts the card back to pending when the relay gives up', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const bridge = await bridgeFor(w)
    // still open when the relay gives up: a card past its expiry is expired instead
    const card = await pendingCard(w, bridge, { expires_at: new Date(w.clock.now() + 30 * DAY).toISOString() })
    await bridge.close()
    const app = await w.k.connectedApp({ deviceKey: w.dev as DeviceKey, visible: false })
    expect((await sendTap(w, await tapBody(w, grant, approveBody(card)))).status).toBe(200)
    expect(w.r.runtime.store.getCard(card.id)?.state).toBe('resolved') // queued: the relay holds it as decided
    w.clock.set(w.clock.now() + 8 * DAY)
    w.r.runtime.hub.sweep()
    await waitFor(() => w.r.runtime.store.getCard(card.id)?.state === 'pending', 5000, 'the card back to pending')
    const upd = await app.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'pending')
    expect(upd.state).toBe('pending')
  })
})
describe('approving any card with the act-device key', () => {
  async function enrolled(w: World) {
    const grant = await registerGrant(w, { scopes: ['reply'] })
    const enclave = await createPhoneKeys() // stands in for the Secure Enclave key
    const cert = await signActDeviceCert({
      deviceId: w.dev.deviceId,
      devicePrivateKey: w.dev.privateKey,
      actPub: enclave.actPub,
      nowMs: w.clock.now(),
    })
    return { grant, enclave, cert }
  }
  type Enrolled = Awaited<ReturnType<typeof enrolled>>
  const putCert = (w: World, cert: unknown, deviceId = w.dev.deviceId) =>
    postJson(w, '/api/push/act-device', cert, sessionHeaders(deviceId))
  const tap = (w: World, e: Enrolled, body: ActBodyT, over: { id?: string } = {}) =>
    signNativeAct({
      deviceId: w.dev.deviceId,
      id: over.id ?? newUlid(),
      ts: new Date(w.clock.now()).toISOString(),
      grant: e.grant,
      cert: e.cert,
      body,
      actPrivateKey: e.enclave.act.privateKey,
    })
  const FEATURES = [NATIVE_ACT_FEATURE, NATIVE_ACT_DEVICE_FEATURE]
  const email = {
    ...cardInput,
    kind: 'email' as const,
    risk: 'high' as const,
    title: 'Send the weekly note',
    destination: [{ label: 'To', value: 'alex@example.com' }],
  }
  const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error]

  it('refuses a certificate no live device key signed', async () => {
    const w = await world()
    const e = await enrolled(w)
    const stranger = await createDeviceKey()
    const forged = await signActDeviceCert({
      deviceId: w.dev.deviceId,
      devicePrivateKey: stranger.privateKey,
      actPub: e.enclave.actPub,
      nowMs: w.clock.now(),
    })
    expect(await errorOf(await putCert(w, forged))).toEqual([401, 'bad_signature'])
    expect(await errorOf(await putCert(w, { ...e.cert, act_pub: w.phone.encPub }))).toEqual([401, 'bad_signature'])
    expect((await putCert(w, e.cert, stranger.deviceId)).status).toBe(403)
    expect((await postJson(w, '/api/push/act-device', e.cert, { 'content-type': 'application/json' })).status).toBe(401)
    w.r.relay.services.db.prepare('update auth_devices set revoked = 1 where id = ?').run(w.dev.deviceId)
    expect((await putCert(w, e.cert)).status).toBe(401)
    expect(w.r.relay.services.db.prepare('select count(*) n from core_native_act_devices').get()).toEqual({ n: 0 })
  })

  it('a replaced certificate is dead even when the key is unchanged', async () => {
    const w = await world()
    const bridge = await bridgeFor(w, FEATURES)
    const e = await enrolled(w)
    expect((await putCert(w, e.cert)).status).toBe(204)
    // a second certificate for the SAME key lands: the phone may still hold the first one
    const other = await signActDeviceCert({
      deviceId: w.dev.deviceId,
      devicePrivateKey: w.dev.privateKey,
      actPub: e.enclave.actPub,
      nowMs: w.clock.now(),
    })
    expect((await putCert(w, other)).status).toBe(204)
    const card = bridge.createCard(email)
    await waitFor(() => eventRows(w, 'card.create') >= 1, 8000, 'the card')
    expect(await errorOf(await sendTap(w, await tap(w, e, approveBody(card))))).toEqual([401, 'bad_signature'])
  })
  it('a high-risk email card is approved by one tap, once: the retry says done and a second tap is refused', async () => {
    const w = await world()
    await registerToken(w)
    const bridge = await bridgeFor(w, FEATURES)
    const e = await enrolled(w)
    expect((await putCert(w, e.cert)).status).toBe(204)
    const card = bridge.createCard(email)
    expect(card.risk).toBe('high')
    await waitFor(() => w.fake.requests.length >= 1, 8000, 'a push')
    const talos = w.fake.requests[0]!.body.talos as { enc?: unknown; card_id?: string }
    const opened = await openPush({
      envelope: talos.enc,
      encPrivate: w.phone.enc.privateKey,
      deviceId: w.dev.deviceId,
      kind: 'card',
      cardId: talos.card_id,
    })
    // what the notification shows, and so what the tap signs
    expect(opened?.b).toContain('Moves 12 drafts')
    expect(opened?.b).toContain('To: alex@example.com')
    const body: ActBodyT = {
      a: 'approve',
      shown_v: '3',
      card_id: opened!.c!,
      payload_hash: opened!.h!,
      shown: shownHash(opened!.b, opened!.s),
    }
    const frame = await tap(w, e, body)
    const first = await sendTap(w, frame)
    expect(await first.json()).toEqual({ ok: true, duplicate: false })
    const got = await bridge.expectFrame('native.act', (f) => f.id === frame.id, { direction: 'in' })
    // the Mac is handed what it needs to check the whole chain itself
    expect((await checkNativeAct(got, w.dev.publicJwk, w.clock.now())).ok).toBe(true)
    expect(await (await sendTap(w, frame)).json()).toEqual({ ok: true, duplicate: true })
    expect(await errorOf(await sendTap(w, await tap(w, e, body)))).toEqual([409, 'card_not_pending'])
    expect(eventRows(w, 'native.act')).toBe(1)
  })
  it.each(['the app', 'the Mac'] as const)(
    'revoking the device from %s turns its held certificate off and deletes it',
    async (from) => {
      const real = await startRealRelay({ env: APNS_ENV })
      try {
        const o = await real.owner()
        const bridge = real.bridge()
        await bridge.connect()
        const cert = await signActDeviceCert({
          deviceId: o.device.deviceId,
          devicePrivateKey: o.device.privateKey,
          actPub: (await createPhoneKeys()).actPub,
          nowMs: Date.now(),
        })
        expect((await real.post('/api/push/act-device', cert, o)).status).toBe(204)
        const held = () => actDevice(real.runtime.store, o.device.deviceId)
        expect(held()?.certJson).toBe(JSON.stringify(cert)) // the control
        const path = `/devices/${o.device.deviceId}/revoke`
        const res =
          from === 'the app' ? await real.post(`/api${path}`, {}, o) : await real.bridgePost(`/bridge${path}`, {})
        expect(res.ok).toBe(true)
        expect(held()).toBeNull()
        expect(real.relay.services.db.prepare('select count(*) n from core_native_act_devices').get()).toEqual({ n: 0 })
        await bridge.close()
      } finally {
        await real.stop()
      }
    },
  )

  it('a card the Mac wants answered in the app is refused even with the certificate', async () => {
    const w = await world()
    const bridge = await bridgeFor(w, FEATURES)
    const e = await enrolled(w)
    await putCert(w, e.cert)
    const fields = [
      { key: CLI_FIELD_KEY, label: 'Command', value: 'talos-app peer link work', editable: false, multiline: false },
    ]
    const card = bridge.createCard({ ...email, fields })
    await waitFor(() => w.r.runtime.store.getCard(card.id) !== null, 5000, 'the card')
    expect(await errorOf(await sendTap(w, await tap(w, e, approveBody(card))))).toEqual([403, 'open_in_app'])
    expect(w.r.runtime.store.getCard(card.id)?.state).toBe('pending')
  })
})

describe('what the relay refuses before anything is queued', () => {
  it("a tap the phone did not sign, a stranger's and junk get 401, and nothing is queued", async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const good = await tapBody(w, grant, { a: 'reply', thread_id: 'general', text: 'x' })
    const stranger = await createDeviceKey()
    for (const [bad, error] of [
      [{ ...good, asig: 'A'.repeat(86) }, 'bad_act_signature'],
      [{ ...good, device_id: stranger.deviceId }, 'bad_signature'],
      ['not json', 'bad_signature'],
    ]) {
      const res = await sendTap(w, bad)
      expect([res.status, await res.json()]).toEqual([401, { error }])
    }
    expect(outboxRows(w)).toBe(0)
  })

  it('a tap under a grant the phone has since replaced is refused', async () => {
    const w = await world()
    const old = await registerGrant(w)
    w.clock.advance(1000)
    await registerGrant(w)
    const res = await sendTap(w, await tapBody(w, old, { a: 'reply', thread_id: 'general', text: 'x' }))
    expect([res.status, await res.json()]).toEqual([401, { error: 'bad_signature' }])
  })

  it('an unknown thread is refused and leaves no claim, so the same bytes cannot be "done" later', async () => {
    const w = await world()
    const grant = await registerGrant(w)
    const frame = await tapBody(w, grant, { a: 'reply', thread_id: 'no_such_thread', text: 'x' })
    expect((await sendTap(w, frame)).status).toBe(404)
    expect(outboxRows(w)).toBe(0)
    expect(w.r.relay.services.db.prepare('select count(*) n from core_native_acts').get()).toEqual({ n: 0 })
  })
})
