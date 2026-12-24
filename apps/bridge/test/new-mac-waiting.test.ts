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
  nativeReplyMessageId,
  newEnrollCode,
  newId,
  newUlid,
  signActDeviceCert,
  signNativeAct,
  signNativeGrant,
  WAITING_FEATURE,
} from '@talos-app/protocol'
import { FakeApp, mkFrame, t } from '@talos-app/testkit'
import { addPinnedDevice, eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(80_000))
let h: Harness
const phones: FakeApp[] = []
afterEach(async () => {
  for (const p of phones.splice(0)) await p.close()
  await h?.stop()
})

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
const text = () => JSON.stringify(h.notes)
const errors = (id: string) =>
  h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'error' && r.raw.ref === id)
const allErrors = () => h.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'error')
const consumed = (id: string) =>
  h.relay.frames.some(
    (r) => r.direction === 'from_bridge' && r.raw.type === 'ack' && r.raw.ref === id && r.raw.stage === 'consumed',
  )
const waiting = (id: string) => h.relay.buffered((e) => e.frame.id === id).length === 1
const hellos = () => h.relay.frames.filter((r) => r.direction === 'to_bridge' && r.raw.type === 'ready').length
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
  // the test of the issue
  test('they reach the agent on a new Mac, or say the phone must be paired again', async () => {
    await newMac()
    await h.app.sendMessage('general', 'please move the dentist to friday')
    await boot()
    await sleep(t(2500))
    const err = h.app.rec.of('error', 'in').map((e) => ({ code: e.code, message: e.message }))
    const reached = text().includes('dentist')
    const toldToPair = err.some((e) => e.code === 'device_not_pinned')
    expect({ reached, toldToPair }).not.toEqual({ reached: false, toldToPair: false })
  })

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
    expect(String(told?.message)).toContain('Pair this phone with your new Mac')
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

  test("a second phone's messages keep waiting after the first phone is paired, until it is paired too", async () => {
    await newMac()
    const other = await phone()
    const m = await other.sendMessage('general', 'from the second phone')
    await boot()
    await waitFor(() => errors(m.id).length === 1, 5000, 'the second phone to be told')
    await sleep(20) // the pairing below is later than the message on any clock tick
    await pair(h.app)
    await waitFor(() => hellos() === 2, 10_000, 'the replay after the pairing')
    await sleep(t(500))
    expect(consumed(m.id)).toBe(false)
    expect(text()).not.toContain('from the second phone')
    await pair(other)
    await waitFor(() => consumed(m.id), 10_000, 'the message of the second phone')
    expect(text()).toContain('from the second phone')
  })

  test('they still wait after the new Mac restarts its connection', async () => {
    await newMac()
    const m = await h.app.sendMessage('general', 'still here')
    await boot()
    await waitFor(() => errors(m.id).length === 1, 5000, 'the phone to be told')
    h.relay.dropBridge()
    await waitFor(() => hellos() === 2, 10_000, 'the reconnect')
    await sleep(t(500))
    expect(errors(m.id)).toHaveLength(1) // not told again
    expect(waiting(m.id)).toBe(true)
    await pair(h.app)
    await waitFor(() => consumed(m.id), 10_000, 'the message')
    expect(text()).toContain('still here')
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

  test('a revoked phone never waits: its message is refused for good', async () => {
    await newMac()
    h.bridge.ctx.devices.revoke(h.app.device.deviceId, new Date().toISOString())
    const m = await h.app.sendMessage('general', 'from a revoked phone')
    await boot()
    await waitFor(() => consumed(m.id), 5000, 'the refusal')
    expect(errors(m.id).map((r) => r.raw.code)).toEqual(['sig_invalid'])
    expect(text()).not.toContain('from a revoked phone')
  })

  test('a phone revoked while its message waits: the message is refused then, not kept', async () => {
    await newMac()
    const m = await h.app.sendMessage('general', 'sent before the revoke')
    await boot()
    await waitFor(() => errors(m.id).length === 1, 5000, 'the phone to be told')
    h.relay.sendToBridge(mkFrame('device.revoked', { device_id: h.app.device.deviceId }))
    await waitFor(() => consumed(m.id), 10_000, 'the refusal')
    expect(errors(m.id).at(-1)?.raw.code).toBe('sig_invalid')
    expect(text()).not.toContain('sent before the revoke')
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

  test('on a Mac that already has a paired phone, a new message from an unpaired one is refused, not kept', async () => {
    h = await startHarness()
    const rogue = await phone()
    await sleep(20)
    const m = await rogue.sendMessage('general', 'let me in')
    await waitFor(() => consumed(m.id), 5000, 'the refusal')
    const e = errors(m.id).map((r) => r.raw)
    expect(e.map((r) => r.code)).toEqual(['device_not_pinned'])
    expect(String(e[0]?.message)).toBe('Pair this phone with your Mac, then try again.')
    expect(text()).not.toContain('let me in')
    expect(hellos()).toBe(1)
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

  test('only messages wait: a settings change from an unpaired phone is refused, so it cannot land late', async () => {
    await newMac()
    const f = await h.app.sign({
      ...mkFrame('config.patch'),
      base_rev: 0,
      patch: { agent: { name: 'Late' } },
    })
    h.relay.sendToBridge(f)
    await boot()
    await waitFor(() => errors(String(f.id)).length === 1, 5000, 'the refusal')
    expect(errors(String(f.id))[0]?.raw.code).toBe('device_not_pinned')
    await sleep(t(200))
    expect(waiting(String(f.id))).toBe(false)
  })

  test('a flood of forged messages from made-up phones fills neither the notices nor any list, and the real one still arrives', async () => {
    await newMac()
    const forged: string[] = []
    for (let i = 0; i < 60; i++) {
      const base = await h.app.buildMessage('general', `spam ${i}`)
      const f = { ...base, device_id: `d_${B32[i % 32]}${B32[i >> 5]}${'a'.repeat(18)}` }
      forged.push(f.id)
      h.relay.sendToBridge(f)
    }
    const real = await h.app.sendMessage('general', 'the real one')
    await boot()
    await delivered(real.id)
    await h.bridge.inbound?.idle()
    await eventually(() => expect(allErrors().length).toBeGreaterThan(0))
    await sleep(t(300))
    expect(allErrors().length).toBeLessThanOrEqual(5)
    expect(h.notes).toHaveLength(0)
    expect((h.bridge.inbound as unknown as { inflight: Set<string> }).inflight.size).toBe(0)
    await pair(h.app)
    await waitFor(() => consumed(real.id), 10_000, 'the real message')
    expect(text()).toContain('the real one')
    expect(text()).not.toContain('spam')
    expect(forged.some(consumed)).toBe(false) // unknown phones: never accepted, left to the relay's own time limit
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

  test('one that was changed while it waited is refused by the full check', async () => {
    await newMac()
    const f = { ...(await tap()), body: JSON.stringify({ a: 'reply', thread_id: 'general', text: 'other words' }) }
    h.relay.sendToBridge(f)
    await boot()
    await delivered(f.id)
    await pair(h.app)
    await waitFor(() => consumed(f.id), 10_000, 'the refusal')
    expect(errors(f.id).at(-1)?.raw.code).toBe('sig_invalid')
    expect(text()).not.toContain('other words')
  })

  test('nothing but a Reply waits: an Approve, a certified tap and a body that is no Reply are refused for good', async () => {
    await newMac()
    const taps = [
      await tap({ body: approve }),
      await tap({ cert: true }),
      await tap({ body: 'not json' }),
      await tap({ body: '[]' }),
      await tap({ body: JSON.stringify({ a: 'reply', thread_id: 'general', text: '   ' }) }),
      await tap({ body: JSON.stringify({ ...approve, text: 'x', thread_id: 'general' }) }),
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
    await sleep(t(500))
    expect(hellos()).toBe(1) // nothing waited, so nothing is asked for again
  })

  test('a revoked phone, or an unreadable devices.json: it never waits', async () => {
    await newMac()
    h.bridge.ctx.devices.revoke(h.app.device.deviceId, new Date().toISOString())
    const f = await tap()
    h.relay.sendToBridge(f)
    await boot()
    await waitFor(() => consumed(f.id), 5000, 'the refusal')
    expect(errors(f.id)[0]?.raw.waiting).toBeUndefined()
    writeFileSync(join(h.home, 'devices.json'), '{ broken', { mode: 0o600 })
    const g = await tap()
    h.relay.sendToBridge(g)
    await waitFor(() => consumed(g.id), 5000, 'the second refusal')
    expect(text()).not.toContain('lock screen')
  })

  test('on a Mac that already has a paired phone, a new one is refused, not kept', async () => {
    h = await startHarness({ pinApp: false })
    addPinnedDevice(h.home)
    await sleep(20)
    const f = await tap()
    h.relay.sendToBridge(f)
    await waitFor(() => consumed(f.id), 5000, 'the refusal')
    expect(errors(f.id).map((r) => r.raw.code)).toEqual(['device_not_pinned'])
  })

  test('a Run (it acts) is refused while the phone is not paired', async () => {
    await newMac()
    const { osig: _osig, ...plain } = await h.app.buildMessage('general', 'rm -r build')
    const { osig: _osig2, ...words } = await h.app.buildMessage('general', 'What did I miss?')
    const asked = await h.app.sign({ ...words, intent: 'what_did_i_miss' }) // a question, not a Run: it waits
    h.relay.sendToBridge(asked)
    const f = await h.app.sign({ ...plain, intent: 'run' })
    h.relay.sendToBridge(f)
    await boot()
    await waitFor(() => consumed(String(f.id)), 5000, 'the refusal')
    expect(waiting(String(f.id))).toBe(false)
    expect([consumed(String(asked.id)), waiting(String(asked.id))]).toEqual([false, true])
  })

  test('every waiting message and Reply is marked as waiting, for a relay that keeps the mark, and only one note is sent', async () => {
    const marks = () =>
      h.relay.frames
        .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'receipt' && r.raw.state === 'waiting')
        .map((r) => r.raw.message_id)
    await newMac([WAITING_FEATURE])
    const a = await h.app.sendMessage('general', 'one')
    const b = await h.app.sendMessage('general', 'two')
    await waitFor(() => waiting(b.id), 5000, 'the relay to hold both before the reply comes')
    const f = await tap()
    h.relay.sendToBridge(f)
    await boot()
    await waitFor(() => marks().length === 3, 5000, 'the marks')
    expect(marks()).toEqual([a.client_msg_id, b.client_msg_id, nativeReplyMessageId(f.id)])
    expect(allErrors().map((r) => [r.raw.ref, r.raw.waiting])).toEqual([[a.id, true]])
  })

  test('a relay that does not know the mark is never sent it', async () => {
    await newMac()
    const a = await h.app.sendMessage('general', 'one')
    await boot()
    await waitFor(() => errors(a.id).length === 1, 5000, 'the phone to be told')
    expect(h.relay.frames.some((r) => r.direction === 'from_bridge' && r.raw.type === 'receipt')).toBe(false)
  })
})

describe('a pairing whose notices fail', () => {
  for (const what of ['the notice in the thread', 'the word to the relay'] as const)
    test(`${what} fails: what waited still arrives`, async () => {
      await newMac()
      let failed = what === 'the word to the relay'
      const m = await h.app.sendMessage('general', 'waits through a failure')
      await boot()
      await waitFor(() => errors(m.id).length === 1, 5000, 'the phone to be told')
      if (what === 'the notice in the thread') {
        const { store } = h.bridge.ctx
        const add = store.addMessage.bind(store)
        store.addMessage = (row) => {
          if (row.author !== 'system') return add(row)
          store.addMessage = add
          failed = true
          throw new Error('the disk is full')
        }
      } else {
        const e = h.bridge.enrollment as unknown as { pinned: () => Promise<void> }
        e.pinned = async () => {
          throw new Error('the relay is not there')
        }
      }
      await pair(h.app).catch(() => {})
      await waitFor(() => consumed(m.id), 10_000, 'the message')
      expect(text()).toContain('waits through a failure')
      expect(failed).toBe(true)
    })
})
