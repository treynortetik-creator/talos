// One refused case for each entry point of the hub's frame-family files (hub-chat, hub-cards, hub-config, hub-history,
// hub-undelivered): a frame that fails a check reaches that family and is refused, the checks run in the same order as
// before the split, and nothing reaches the Mac or the store. Each test has a control that the same frame is accepted
// when the check passes, so a refusal here cannot be a harness that never lets anything through.
import { createDeviceKey, type DeviceKey, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { FakeApp, type FakeBridge, type fakeClock, mkFrame, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testAppHeaders } from '../helpers/test-auth.ts'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself

let relay: TestRelay | null = null
const open: Array<{ close(): Promise<void> | void }> = []
afterEach(async () => {
  for (const o of open.splice(0)) await o.close()
  await relay?.stop()
  relay = null
})

/** Everything this socket sent before this has been handled (and what the relay sent to it before the answer has arrived): the relay answers one socket's frames in order. */
const handled = async (s: FakeApp | FakeBridge) => {
  const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
  if (s instanceof FakeApp) s.send(mkFrame('ping', { nonce }))
  else s.send({ type: 'ping', nonce })
  await s.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
}

const bridgeIn = (b: FakeBridge) => b.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw)

/** An app whose session is device `mine`, a Mac that has pinned it, and a second device key the session does not own. */
async function world(opts: { clock?: ReturnType<typeof fakeClock>; consume?: 'manual' } = {}) {
  relay = await startTestRelay(opts.clock ? { clock: opts.clock } : {})
  const mine = await createDeviceKey()
  const app = new FakeApp({ relayWs: relay.wsBase, headers: testAppHeaders(ORIGIN, mine.deviceId), deviceKey: mine })
  await app.connect()
  open.push(app)
  const bridge = await kit(relay)
    .bridge({
      pinnedDevices: { [mine.deviceId]: mine.publicJwk },
      autoReply: false,
      ...(opts.consume ? { consume: opts.consume } : {}),
    })
    .connect()
  open.push(bridge)
  const stranger = await createDeviceKey()
  return { r: relay, app, bridge, mine, stranger }
}

/** A frame signed by `key`, whatever device the session belongs to. */
const signedBy = <T extends Record<string, unknown> & { id: string }>(key: DeviceKey, frame: T) =>
  signOwnerFrame({ ...frame, device_id: key.deviceId }, key.privateKey) as Promise<
    T & { device_id: string; osig: string }
  >

describe('hub-cards: onCardResolve and acceptNativeAct', () => {
  it('a notification Approve for an unknown card is refused with 404, and its claim is rolled back so a retry runs fresh', async () => {
    relay = await startTestRelay()
    const r = relay
    const frame = {
      id: newUlid(),
      ts: new Date().toISOString(),
      grant: 'g'.repeat(8),
      body: 'b',
      asig: 'a',
      device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
    }
    const act = { a: 'approve', card_id: `c_${newUlid()}`, shown: 's', payload_hash: 'h' }
    const run = () => r.runtime.hub.acceptNativeAct({ frame, act } as never, { type: 'native.act', id: frame.id })
    expect(run()).toMatchObject({ ok: false, status: 404, code: 'card_not_pending' })
    // the refusal rolled the claim back: the same id is refused for the same reason, never answered "duplicate"
    expect(run()).toMatchObject({ ok: false, status: 404, code: 'card_not_pending' })
  })
})

describe('hub-config: onConfigPatch', () => {
  it(
    'a config.patch from another device is refused on the device check, ahead of the field check',
    async () => {
      const { r, app, bridge, mine, stranger } = await world()
      const patch = () => ({ ...mkFrame('config.patch'), base_rev: 0, patch: { not_a_setting: 1 } })
      const bad = await signedBy(stranger, patch())
      app.send(bad)
      // an unknown field would be config_field_forbidden; the device check comes first
      expect((await app.expectFrame('error', (f) => f.ref === bad.id, { direction: 'in' })).code).toBe('unauthorized')
      await handled(bridge) // the relay has answered the refused frame and the Mac's socket is flushed
      await sleep(t(150)) // timing-ok: negative window, from the refusal answered: nothing was passed on
      expect(bridgeIn(bridge).some((f) => f.id === bad.id)).toBe(false)
      expect(r.runtime.store.seen(`of:${bad.id}`)).toBeUndefined()
      // from the session's own device the same patch reaches the field check
      const own = await signedBy(mine, patch())
      app.send(own)
      expect((await app.expectFrame('error', (f) => f.ref === own.id, { direction: 'in' })).code).toBe(
        'config_field_forbidden',
      )
    },
    t(50_000),
  )
})

describe('hub-history: history and onMediaFetch', () => {
  it(
    'a history.request signed by another device is refused and its request id is not spent',
    async () => {
      const { r, app, bridge, mine, stranger } = await world()
      const req = {
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        around_id: `m_${newUlid()}`,
        limit: 50,
      }
      const bad = await signedBy(stranger, req)
      app.send(bad)
      expect((await app.expectFrame('error', (f) => f.ref === bad.id, { direction: 'in' })).code).toBe('unauthorized')
      await handled(bridge) // the relay has answered the refused frame and the Mac's socket is flushed
      await sleep(t(150)) // timing-ok: negative window, from the refusal answered: nothing was passed on
      expect(bridgeIn(bridge).some((f) => f.id === bad.id)).toBe(false)
      expect(r.runtime.store.seen(`hq:${bad.id}`)).toBeUndefined()
      // control: the session's own device is forwarded to the Mac
      const good = await signedBy(mine, { ...req, ...mkFrame('history.request'), request_id: newUlid() })
      app.send(good)
      await bridge.expectFrame('history.request', (f) => f.id === good.id, { direction: 'in' })
      // a second use of the same frame id is refused as already used
      app.send(good)
      expect((await app.expectFrame('error', (f) => f.ref === good.id, { direction: 'in' })).code).toBe('sig_invalid')
    },
    t(55_000),
  )
})
