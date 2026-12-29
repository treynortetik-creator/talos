// #2223: what the owner wrote while the old Mac was dead waits on the relay until the phone is paired with the new Mac. The
// REAL bridge (its own relay client, inbound, devices.json) against the test relay.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type ActBodyT,
  bindingMac,
  createDeviceKey,
  createPhoneKeys,
  deriveEnrollAuth,
  deriveEnrollBind,
  enrollAuthHash,
  enrollCodeId,
  newEnrollCode,
  newId,
  newUlid,
  signActDeviceCert,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { FakeApp, mkFrame, t } from '@talos-app/testkit'
import { addPinnedDevice, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(80_000))
let h: Harness
const phones: FakeApp[] = []
afterEach(async () => {
  for (const p of phones.splice(0)) await p.close()
  await h?.stop()
})
const text = () => JSON.stringify(h.notes)
const errors = (id: string) =>
  h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'error' && r.raw.ref === id)
const allErrors = () => h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'error')
const consumed = (id: string) =>
  h.relay.frames.some(
    (r) => r.direction === 'from_bridge' && r.raw.type === 'ack' && r.raw.ref === id && r.raw.stage === 'consumed',
  )
const waiting = (id: string) => h.relay.buffered((e) => e.frame.id === id).length === 1
const delivered = (id: string) =>
  waitFor(
    () =>
      h.relay.frames.some(
        (r) => r.direction === 'from_bridge' && r.raw.type === 'ack' && r.raw.ref === id && r.raw.stage !== 'consumed',
      ),
    5000,
    'the bridge to have the frame',
  )

async function phone() {
  const p = new FakeApp({ relayWs: h.relay.wsBase })
  await p.connect()
  phones.push(p)
  return p
}

/** A new Mac: a fresh Talos home, so devices.json lists nobody. The relay still has the phone pinned. */
async function newMac(relayFeatures?: string[]) {
  h = await startHarness({ startBridge: false, pinApp: false, ...(relayFeatures ? { relay: { relayFeatures } } : {}) })
}
async function boot() {
  h.bridge.start()
  await h.relay.expectFrame('ready', () => true, { direction: 'to_bridge' })
}

/** The whole pairing: a code on the Mac, the phone's binding through the relay, the owner's y. */
async function pair(p: FakeApp) {
  const code = newEnrollCode()
  const codeId = enrollCodeId(enrollAuthHash(deriveEnrollAuth(code)))
  const { files } = h.bridge.enrollment
  files.writePending(codeId, {
    code,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  })
  h.relay.sendToBridge(
    mkFrame('device.enrolled', {
      code_id: codeId,
      device: { id: p.device.deviceId, name: 'phone', pubkey_jwk: p.device.publicJwk },
      binding: bindingMac(deriveEnrollBind(code), p.device.deviceId, p.device.publicJwk),
      credential_id: 'cred-1',
    }),
  )
  await waitFor(() => files.readConfirm(codeId) !== undefined, 5000, 'the Mac to ask')
  files.writeAnswer(codeId, { yes: true, device_id: p.device.deviceId })
  await h.bridge.enrollment.poll()
  await waitFor(() => h.bridge.ctx.devices.pinnedKey(p.device.deviceId) !== undefined, 5000, 'the pin')
}

describe('messages sent while the old Mac was dead', () => {
  test('they wait on the relay, the phone is told once to pair, and pairing delivers them in order', async () => {
    await newMac()
    const a = await h.app.sendMessage('general', 'first: the dentist')
    const b = await h.app.sendMessage('general', 'second: the plumber')
    await boot()
    await waitFor(() => errors(a.id).length === 1, 5000, 'the phone to be told')
    await delivered(b.id)
    await h.bridge.inbound?.idle()
    const told = errors(a.id)[0]?.raw
    expect(told?.code).toBe('device_not_pinned')
    expect(allErrors()).toHaveLength(1)
    expect([consumed(a.id), consumed(b.id)]).toEqual([false, false])
    expect([waiting(a.id), waiting(b.id)]).toEqual([true, true])
    expect(text()).not.toContain('dentist') // nothing of an unpaired phone reaches the agent
    expect(text()).not.toContain('signature check')
    await pair(h.app)
    await waitFor(() => consumed(a.id) && consumed(b.id), 10_000, 'both to be delivered')
    expect(text().indexOf('first: the dentist')).toBeGreaterThan(-1)
    expect(text().indexOf('second: the plumber')).toBeGreaterThan(text().indexOf('first: the dentist'))
    expect(text().split('first: the dentist')).toHaveLength(2) // once
    expect([waiting(a.id), waiting(b.id)]).toEqual([false, false])
  })
})

describe('waiting never weakens the checks', () => {
  test('a waiting message that was changed, or signed by another key, is refused once the phone is paired', async () => {
    await newMac()
    const good = await h.app.buildMessage('general', 'legit')
    const tampered = { ...good, text: 'tampered' }
    const stranger = await createDeviceKey()
    const { signOwnerFrame } = await import('@talos-app/protocol')
    const base = { ...(await h.app.buildMessage('general', 'forged')), osig: undefined } as Record<string, unknown>
    const forged = await signOwnerFrame(base, stranger.privateKey)
    h.relay.sendToBridge(tampered)
    h.relay.sendToBridge(forged)
    await boot()
    await waitFor(() => allErrors().length === 1, 5000, 'the phone to be told')
    await pair(h.app)
    for (const id of [tampered.id, forged.id as string]) {
      await waitFor(() => consumed(id), 10_000, 'the refusal')
      expect(errors(id).at(-1)?.raw.code).toBe('sig_invalid')
    }
    expect(text()).not.toContain('tampered')
    expect(text()).not.toContain('forged')
  })

  test('an unreadable devices.json: nothing waits, since the phone may be a revoked one', async () => {
    await newMac()
    writeFileSync(join(h.home, 'devices.json'), '{ broken', { mode: 0o600 })
    const m = await h.app.sendMessage('general', 'who am I')
    await boot()
    await waitFor(() => consumed(m.id), 5000, 'the refusal')
    expect(errors(m.id).map((r) => r.raw.code)).toEqual(['sig_invalid'])
    expect(readFileSync(join(h.home, 'devices.json'), 'utf8')).toBe('{ broken')
  })

  test('revoking the only phone does not make the Mac new again', async () => {
    h = await startHarness()
    addPinnedDevice(h.home)
    for (const d of h.bridge.ctx.devices.list()) h.bridge.ctx.devices.revoke(d.id, new Date().toISOString())
    const rogue = await phone()
    await sleep(20)
    const m = await rogue.sendMessage('general', 'let me in')
    await waitFor(() => consumed(m.id), 5000, 'the refusal')
    expect(errors(m.id).map((r) => r.raw.code)).toEqual(['device_not_pinned'])
  })
})

describe('a Reply typed in a notification', () => {
  type Tap = { body?: ActBodyT | string; cert?: boolean; at?: number }
  /** A notification tap of the unpaired phone, as the relay hands it over. */
  async function tap(x: Tap = {}) {
    const { deviceId, privateKey } = h.app.device
    const at = x.at ?? Date.now()
    const keys = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId,
      devicePrivateKey: privateKey,
      encPub: keys.encPub,
      actPub: keys.actPub,
      nowMs: at,
    })
    const cert = x.cert
      ? await signActDeviceCert({
          deviceId,
          devicePrivateKey: privateKey,
          actPub: (await createPhoneKeys()).actPub,
          nowMs: at,
        })
      : undefined
    const body = x.body ?? { a: 'reply', thread_id: 'general', text: 'typed on the lock screen' }
    const f = await signNativeAct({
      deviceId,
      id: newUlid(),
      ts: new Date(at).toISOString(),
      grant,
      body: (typeof body === 'string' ? { a: 'reply', thread_id: 'general', text: 'x' } : body) as ActBodyT,
      actPrivateKey: keys.act.privateKey,
    })
    return { ...f, ...(typeof body === 'string' ? { body } : {}), ...(cert ? { cert: JSON.stringify(cert) } : {}) }
  }
  const approve: ActBodyT = {
    a: 'approve',
    card_id: newId('c'),
    payload_hash: `sha256:${'a'.repeat(64)}`,
    shown: `sha256:${'b'.repeat(64)}`,
    shown_v: '3',
  }

  test('it waits like a message, and reaches the agent once, in its place, after the pairing', async () => {
    await newMac()
    const before = await h.app.sendMessage('general', 'sent before the reply')
    await waitFor(() => waiting(before.id), 5000, 'the relay to hold it before the reply comes')
    const f = await tap()
    h.relay.sendToBridge(f)
    await boot()
    await delivered(f.id)
    await h.bridge.inbound?.idle()
    expect([consumed(f.id), waiting(f.id)]).toEqual([false, true])
    expect(text()).not.toContain('lock screen')
    await pair(h.app)
    await waitFor(() => consumed(f.id) && consumed(before.id), 10_000, 'both to be delivered')
    expect(text().split('typed on the lock screen')).toHaveLength(2)
    expect(text().indexOf('sent before the reply')).toBeLessThan(text().indexOf('typed on the lock screen'))
  })

  test('nothing but a Reply waits: an Approve, a certified tap and a body that is no Reply are refused for good', async () => {
    await newMac()
    const taps = [
      await tap({ body: approve }),
      await tap({ cert: true }),
      await tap({ body: JSON.stringify({ a: 'reply', thread_id: 'general', text: 'x', card_id: approve.card_id }) }),
    ]
    for (const f of taps) h.relay.sendToBridge(f)
    await boot()
    for (const f of taps) {
      await waitFor(() => consumed(f.id), 5000, `the refusal of ${f.body}`)
      expect(errors(f.id).map((r) => r.raw.code)).toEqual(['device_not_pinned'])
      expect(errors(f.id)[0]?.raw.waiting).toBeUndefined()
      expect(waiting(f.id)).toBe(false)
    }
    await pair(h.app)
  })
})
