// The kit's FakeRelay routes a history page as the real hub does (apps/relay/src/core/hub-bridge-frames.ts, `history.page`): the
// Mac's answer goes to the socket that asked for it, once, and to no other app; a second page for the same request is dropped.
import { afterEach, describe, expect, it } from 'vitest'
import { FakeApp, FakeBridge, FakeRelay, mkFrame, sleep, t } from '../src/index.ts'

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s()
})

async function rig() {
  const relay = await new FakeRelay().start()
  const app = new FakeApp({ relayWs: relay.wsBase })
  const other = new FakeApp({ relayWs: relay.wsBase })
  await app.connect()
  await other.connect()
  const bridge = await new FakeBridge({
    relayWs: relay.wsBase,
    key: relay.bridgeKey,
    autoReply: false,
    pinnedDevices: { [app.device.deviceId]: app.device.publicJwk },
  }).connect()
  stops.push(async () => {
    await app.close()
    await other.close()
    await bridge.close()
    ;(relay as unknown as { server?: { closeAllConnections?: () => void } }).server?.closeAllConnections?.()
    await relay.stop()
  })
  const pagesOf = (a: FakeApp) =>
    a.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'history.page').map((r) => r.raw)
  return { app, other, bridge, pagesOf }
}

describe("the fake relay's history route", () => {
  it('the page goes to the asker alone, once', async () => {
    const { app, other, bridge, pagesOf } = await rig()
    const ask = await app.sign({ ...mkFrame('history.request'), thread_id: 'general', limit: 5, request_id: 'rq_1' })
    app.send(ask)
    const req = await bridge.expectFrame('history.request', () => true, { direction: 'in' })
    const page = (text: string) =>
      mkFrame('history.page', { request_id: req.request_id, thread_id: 'general', messages: [], has_more: false, text })
    bridge.send(page('first') as never)
    await app.expectFrame('history.page' as never, () => true, { direction: 'in' })
    bridge.send(page('second') as never) // the request was answered: nobody gets this one
    await sleep(t(200)) // long enough for a frame the relay would pass on to arrive
    expect(pagesOf(app)).toHaveLength(1)
    expect(pagesOf(other)).toHaveLength(0)
  })

  it('a page nobody asked for reaches no app', async () => {
    const { app, other, bridge, pagesOf } = await rig()
    bridge.send(
      mkFrame('history.page', {
        request_id: 'rq_unknown',
        thread_id: 'general',
        messages: [],
        has_more: false,
      }) as never,
    )
    await sleep(t(200)) // long enough for a frame the relay would pass on to arrive
    expect(pagesOf(app)).toHaveLength(0)
    expect(pagesOf(other)).toHaveLength(0)
  })
})
