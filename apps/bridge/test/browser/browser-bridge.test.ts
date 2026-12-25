// The browser panel through the REAL Bridge, over the (fake) relay: a signed open and every signed input are checked like any
// owner frame (signature over the raw JSON, a pinned device, a two-minute age, an id never seen) and only then reach the browser.
// The browser is a stand-in (fake-cdp.ts); everything else is the real wiring. Frames are pushed straight to the Mac, as a relay
// that does as it likes could. "Nothing happened" is proved by a good frame sent LAST: once it lands, those before it were handled.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type BrowserEventT,
  createDeviceKey,
  newUlid,
  signOwnerFrame,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import type { BrowserWiringOptions, ChromeLike } from '../../src/browser/wiring.ts'
import { type Harness, startHarness, waitFor } from '../helpers.ts'
import { FakeCdp, fakeJpeg } from './fake-cdp.ts'

setDefaultTimeout(t(300_000))

type Raw = Record<string, unknown>

class FakeKeeper implements ChromeLike {
  reachable = false
  wsUrl: string | null = null
  reason: string | null = null
  notInstalled = false
  rechecks = 0
  started = 0
  stopped = 0
  private changed: Array<() => void> = []
  constructor(private readonly url: string) {}
  start() {
    this.started++
  }
  async stop() {
    this.stopped++
  }
  onChange(fn: () => void) {
    this.changed.push(fn)
  }
  recheck() {
    this.rechecks++
  }
  set(up: boolean) {
    this.reachable = up
    this.wsUrl = up ? this.url : null
    for (const fn of this.changed) fn()
  }
}

let h: Harness | undefined
let cdp: FakeCdp | undefined
afterEach(async () => {
  await h?.stop()
  cdp?.stop()
  h = undefined
  cdp = undefined
})

let ups = 0
async function start(up = true, installer?: NonNullable<BrowserWiringOptions['installer']>) {
  ups = 0
  cdp = new FakeCdp()
  const keeper = new FakeKeeper(cdp.url)
  if (up) keeper.set(true)
  h = await startHarness({
    // a relay that takes the long feature list (the newest feature is last in it)
    relay: { relayFeatures: [WIDE_FEATURES_FEATURE] },
    bridge: { browser: { keeper, whenUp: () => ups++, ...(installer ? { installer } : {}) } },
  })
  return { x: h, cdp, keeper }
}

const vid = () => `bv_${newUlid()}`
const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && (r.raw as Raw).type === type).map((r) => r.raw as Raw)
const answered = (x: Harness, ref: unknown) =>
  x.relay.frames.some((r) => r.direction === 'from_bridge' && (r.raw as Raw).ref === ref)
const push = (x: Harness, f: Raw) => void x.relay.sendToBridge(f, { durable: false })

const openFrame = (x: Harness, id: string, ts?: string, extra: Raw = {}) =>
  x.app.sign({ ...mkFrame('browser.open', {}, ts), view_id: id, max_w: 640, max_h: 400, ...extra })
const inputFrame = (x: Harness, id: string, n: number, ev: BrowserEventT, ts?: string) =>
  x.app.sign({ ...mkFrame('browser.input', {}, ts), view_id: id, n, ev })
const text = (s: string): BrowserEventT => ({ type: 'text', s })

async function openShown(x: Harness, c: FakeCdp) {
  const id = vid()
  push(x, await openFrame(x, id))
  await waitFor(() => c.casting().length === 1, t(5000), 'the screencast')
  c.paint(fakeJpeg(640, 400))
  await waitFor(() => fromBridge(x, 'browser.frame').length === 1, t(5000), 'the picture')
  // the page says it drew it: what its input is aimed at
  push(x, { ...mkFrame('browser.ack'), view_id: id, upto: 1 })
  return id
}
const typed = (c: FakeCdp) => c.of('Input.insertText').map((k) => k.params.text)
async function barrier(x: Harness, c: FakeCdp, id: string, n: number) {
  push(x, await inputFrame(x, id, n, text('GOOD')))
  await waitFor(() => typed(c).includes('GOOD'), t(5000), 'the good input')
}

describe('the browser through the bridge', () => {
  test('a signed open sends tabs and pictures; the ack gives credit; a signed input reaches the page', async () => {
    const { x, cdp: c } = await start()
    const id = await openShown(x, c)
    expect(fromBridge(x, 'browser.tabs')[0]).toMatchObject({ view_id: id })
    expect(fromBridge(x, 'browser.frame')[0]).toMatchObject({ view_id: id, seq: 1, w: 640, h: 400 })
    push(x, await inputFrame(x, id, 1, { type: 'click', x: 10, y: 20, button: 'left', count: 1 }))
    await barrier(x, c, id, 2)
    expect(c.of('Input.dispatchMouseEvent')[0]?.params).toMatchObject({ type: 'mousePressed', x: 20, y: 40 })
    // the window is three: three more go, the next waits for the page's ack
    for (let i = 2; i <= 4; i++) {
      c.paint(fakeJpeg(640, 400)) // sent once the gap of the frame rate has passed
      await waitFor(() => fromBridge(x, 'browser.frame').length === i, t(5000), `picture ${i}`)
    }
    c.paint(fakeJpeg(640, 400))
    await waitFor(() => c.unacked() === 1, t(5000), 'the fifth held')
    expect(fromBridge(x, 'browser.frame')).toHaveLength(4)
    push(x, { ...mkFrame('browser.ack'), view_id: id, upto: 4 })
    await waitFor(() => fromBridge(x, 'browser.frame').length === 5, t(5000), 'the held picture')
  })

  test('an open that is unsigned, from a stranger, changed, old or replayed starts nothing', async () => {
    const { x, cdp: c } = await start()
    const stranger = await createDeviceKey()
    const good = await openFrame(x, vid())
    const { osig: _o, ...unsigned } = await openFrame(x, vid())
    const strange = await signOwnerFrame(
      { ...mkFrame('browser.open'), view_id: vid(), max_w: 640, max_h: 400, device_id: stranger.deviceId },
      stranger.privateKey,
    )
    const changed = { ...(await openFrame(x, vid())), max_w: 641 }
    const old = await openFrame(x, vid(), new Date(Date.now() - 3 * 60_000).toISOString())
    for (const f of [unsigned, strange, changed, old]) push(x, f as Raw)
    await waitFor(() => [unsigned, strange, changed, old].every((f) => answered(x, f.id)), t(5000), 'four refusals')
    push(x, good)
    await waitFor(() => c.casting().length === 1, t(5000), 'the good one')
    push(x, good) // the same bytes again
    push(x, await openFrame(x, vid()))
    await waitFor(() => c.casting().length === 2, t(5000), 'a second view')
    expect(c.of('Page.startScreencast')).toHaveLength(2)
    expect(fromBridge(x, 'browser.closed')).toEqual([]) // a replay neither opens nor ends anything
  })

  test('an input that is unsigned, from a stranger, changed, old or replayed does nothing', async () => {
    const { x, cdp: c } = await start()
    const id = await openShown(x, c)
    const stranger = await createDeviceKey()
    const first = await inputFrame(x, id, 1, text('once'))
    push(x, first)
    await waitFor(() => typed(c).length === 1, t(5000), 'the first')
    const { osig: _o, ...unsigned } = await inputFrame(x, id, 2, text('unsigned'))
    const strange = await signOwnerFrame(
      { ...mkFrame('browser.input'), view_id: id, n: 2, ev: text('stranger'), device_id: stranger.deviceId },
      stranger.privateKey,
    )
    const changed = { ...(await inputFrame(x, id, 2, text('a'))), ev: text('changed') }
    const old = await inputFrame(x, id, 2, text('old'), new Date(Date.now() - 3 * 60_000).toISOString())
    const ahead = await inputFrame(x, id, 2, text('ahead'), new Date(Date.now() + 3 * 60_000).toISOString())
    const bad = [unsigned, strange, changed, old, ahead]
    for (const f of bad) push(x, f as Raw)
    await waitFor(() => bad.every((f) => answered(x, f.id)), t(5000), 'five refusals')
    push(x, first) // a replay
    await barrier(x, c, id, 2)
    expect(typed(c)).toEqual(['once', 'GOOD'])
    expect(fromBridge(x, 'browser.closed')).toEqual([])
  })

  test('another PINNED device cannot type into or close a view it did not open', async () => {
    const { x, cdp: c } = await start()
    const other = await createDeviceKey()
    x.bridge.ctx.devices.pin(
      { id: other.deviceId, name: 'Other', pubkey_jwk: other.publicJwk },
      new Date().toISOString(),
    )
    const id = await openShown(x, c)
    const sign = (f: Raw): Promise<Raw> => signOwnerFrame({ ...f, device_id: other.deviceId }, other.privateKey)
    const input = await sign({ ...mkFrame('browser.input'), view_id: id, n: 1, ev: text('mine now') })
    const close = await sign({ ...mkFrame('browser.close'), view_id: id })
    for (const f of [input, close]) push(x, f)
    await waitFor(() => x.bridge.ctx.store.hasSeen(close.id as string), t(5000), 'both handled')
    await barrier(x, c, id, 1)
    expect(typed(c)).toEqual(['GOOD'])
  })

  test("the owner's close ends the view; so do the relay's word that the page left, a revoke and a lost relay", async () => {
    const { x, cdp: c } = await start()
    let id = await openShown(x, c)
    push(x, await x.app.sign({ ...mkFrame('browser.close'), view_id: id }))
    await waitFor(() => c.casting().length === 0, t(5000), 'closed by the owner')
    id = vid()
    push(x, await openFrame(x, id))
    await waitFor(() => c.casting().length === 1, t(5000), 'again')
    push(x, { ...mkFrame('browser.closed'), view_id: id, why: 'gone' })
    await waitFor(() => c.casting().length === 0, t(5000), 'the page left')
    push(x, await openFrame(x, vid()))
    await waitFor(() => c.casting().length === 1, t(5000), 'again')
    x.relay.kickBridge(1012)
    await waitFor(() => c.casting().length === 0, t(10_000), 'the relay went')
    await waitFor(() => x.bridge.client?.connected === true, t(10_000), 'back')
    id = vid()
    push(x, await openFrame(x, id))
    await waitFor(() => c.casting().length === 1, t(5000), 'again')
    push(x, { ...mkFrame('device.revoked'), device_id: x.app.device.deviceId })
    await waitFor(() => c.casting().length === 0, t(5000), 'revoked')
    await waitFor(() => fromBridge(x, 'browser.closed').some((f) => f.view_id === id), t(5000), 'and told')
  })

  test('a missing browser that can be installed: the refusal says so, and a signed open with install:true installs it and opens', async () => {
    let finish: () => void = () => {}
    const heard: Array<(pct: number) => void> = []
    const installer = {
      installableMb: 202,
      subscribe: (fn: (pct: number) => void) => {
        heard.push(fn)
        return () => {}
      },
      install: () => new Promise<void>((resolve) => (finish = resolve)),
    }
    const { x, cdp: c, keeper } = await start(false, installer)
    keeper.notInstalled = true
    keeper.reason = "The browser isn't installed on this computer yet."
    const plain = vid()
    push(x, await openFrame(x, plain))
    await waitFor(() => fromBridge(x, 'browser.closed').length === 1, t(5000), 'the refusal')
    expect(fromBridge(x, 'browser.closed')[0]).toMatchObject({
      view_id: plain,
      why: 'refused',
      reason: "The browser isn't installed on this Mac yet.",
    })
    expect(fromBridge(x, 'browser.closed')[0]).not.toHaveProperty('installable_mb')
    // the hint is its own frame, ahead of the close
    expect(fromBridge(x, 'browser.install')).toMatchObject([{ view_id: plain, pct: 0, installable_mb: 202 }])
    const id = vid()
    push(x, await openFrame(x, id, undefined, { install: true }))
    await waitFor(() => heard.length === 1, t(5000), 'the install began for this view')
    heard[0]?.(40)
    await waitFor(() => fromBridge(x, 'browser.install').length === 2, t(5000), 'the progress frame')
    expect(fromBridge(x, 'browser.install')[1]).toMatchObject({ view_id: id, pct: 40 })
    finish()
    await waitFor(() => keeper.rechecks === 1, t(5000), 'the keeper looked again')
    keeper.notInstalled = false
    keeper.set(true)
    expect(ups).toBe(1) // once it is up, the agent's tools are entered
    await waitFor(() => c.casting().length === 1, t(5000), 'the screencast: the view opened by itself')
    expect(fromBridge(x, 'browser.closed')).toHaveLength(1)
  })
})
