// The browser panel through the REAL Bridge, over the (fake) relay: a signed open and every signed input are checked like any
// owner frame (signature over the raw JSON, a pinned device, a two-minute age, an id never seen) and only then reach the browser.
// The browser is a stand-in (fake-cdp.ts); everything else is the real wiring. Frames are pushed straight to the Mac, as a relay
// that does as it likes could. "Nothing happened" is proved by a good frame sent LAST: once it lands, those before it were handled.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_VIEW_FEATURE,
  type BrowserEventT,
  createDeviceKey,
  newUlid,
  READY_WIDE_FEATURE,
  signOwnerFrame,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { BROWSER_PORT } from '../../src/browser/chrome.ts'
import { type BrowserWiringOptions, browserPlace, type ChromeLike, closeSwitchedOff } from '../../src/browser/wiring.ts'
import { bridgeFeatures } from '../../src/handshake.ts'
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

async function start(up = true, installer?: NonNullable<BrowserWiringOptions['installer']>) {
  cdp = new FakeCdp()
  const keeper = new FakeKeeper(cdp.url)
  if (up) keeper.set(true)
  h = await startHarness({
    // a relay that takes the long feature list (the newest feature is last in it)
    relay: { relayFeatures: [WIDE_FEATURES_FEATURE] },
    bridge: { browser: { keeper, ...(installer ? { installer } : {}) } },
  })
  return { x: h, cdp, keeper }
}

const vid = () => `bv_${newUlid()}`
const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && (r.raw as Raw).type === type).map((r) => r.raw as Raw)
const answered = (x: Harness, ref: unknown) =>
  x.relay.frames.some((r) => r.direction === 'from_bridge' && (r.raw as Raw).ref === ref)
const push = (x: Harness, f: Raw) => void x.relay.sendToBridge(f, { durable: false })
const hellos = (x: Harness) => fromBridge(x, 'hello').map((f) => (f.client as { features?: string[] }).features ?? [])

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

  test('only an open and a close are remembered as seen: an input is dropped by its number, not stored', async () => {
    const { x, cdp: c } = await start()
    const id = vid()
    const open = await openFrame(x, id)
    push(x, open)
    await waitFor(() => c.casting().length === 1, t(5000), 'the screencast')
    c.paint(fakeJpeg(640, 400))
    await waitFor(() => fromBridge(x, 'browser.frame').length === 1, t(5000), 'the picture')
    push(x, { ...mkFrame('browser.ack'), view_id: id, upto: 1 })
    const first = await inputFrame(x, id, 1, text('once'))
    push(x, first)
    await waitFor(() => typed(c).length === 1, t(5000), 'the input')
    expect(x.bridge.ctx.store.hasSeen(open.id as string)).toBe(true)
    expect(x.bridge.ctx.store.hasSeen(first.id as string)).toBe(false)
    push(x, first) // the same bytes again: the number is behind, so nothing is typed twice
    await barrier(x, c, id, 2)
    expect(typed(c)).toEqual(['once', 'GOOD'])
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

  for (const why of ['lag', 'gone', 'refused'])
    test(`the relay saying browser.closed ${why} stops that view's screencast`, async () => {
      const { x, cdp: c } = await start()
      const id = await openShown(x, c)
      push(x, { ...mkFrame('browser.closed'), view_id: id, why })
      await waitFor(() => c.of('Page.stopScreencast').length === 1, t(5000), 'the stop')
      expect(x.bridge.ctx.browser?.viewCount()).toBe(0)
      expect(fromBridge(x, 'browser.closed')).toEqual([]) // the relay already let go of it
    })

  test('an open that fails inside the Mac is still answered', async () => {
    const { x } = await start()
    const browser = x.bridge.ctx.browser as NonNullable<Harness['bridge']['ctx']['browser']>
    browser.open = () => Promise.reject(new Error('boom'))
    const open = await openFrame(x, vid())
    push(x, open)
    await waitFor(() => answered(x, open.id), t(5000), 'an answer')
    expect(fromBridge(x, 'error').find((f) => f.ref === open.id)).toMatchObject({ code: 'internal' })
  })

  test('an agent that is slow to hear of a forged frame does not hold the next open up', async () => {
    const { x, cdp: c } = await start()
    x.bridge.setEmit(() => new Promise<void>(() => {}))
    const changed = { ...(await openFrame(x, vid())), max_w: 641 }
    push(x, changed as Raw)
    push(x, await openFrame(x, vid()))
    await waitFor(() => c.casting().length === 1, t(5000), 'the good one')
    expect(answered(x, changed.id)).toBe(true)
  })

  test('browser-click-mods/1 is listed with the view, last of all (an older page goes without it first), and never without a browser', () => {
    const all = bridgeFeatures({ browser: {} }).filter((f) => f !== READY_WIDE_FEATURE) // the relay's marker is last of all
    expect(all.at(-1)).toBe(BROWSER_CLICK_MODS_FEATURE)
    expect(all.at(-2)).toBe(BROWSER_VIEW_FEATURE)
    expect(bridgeFeatures({})).not.toContain(BROWSER_CLICK_MODS_FEATURE)
  })

  test('browser-view/1 is listed with the browser down, and an open is refused with the reason', async () => {
    const { x, cdp: c, keeper } = await start(false)
    expect(keeper.started).toBe(1)
    expect(bridgeFeatures(x.bridge.ctx)).toContain(BROWSER_VIEW_FEATURE)
    expect(hellos(x).at(-1)).toContain(BROWSER_VIEW_FEATURE)
    expect(hellos(x).at(-1)).toContain(BROWSER_CLICK_MODS_FEATURE)
    keeper.reason = 'Chrome for Testing is not installed on this computer.'
    const id = vid()
    push(x, await openFrame(x, id))
    await waitFor(() => fromBridge(x, 'browser.closed').length === 1, t(5000), 'the answer')
    expect(fromBridge(x, 'browser.closed')[0]).toMatchObject({ view_id: id, why: 'refused', reason: keeper.reason })
    // it comes up and goes down again with the relay connection left alone
    const said = hellos(x).length
    keeper.set(true)
    await openShown(x, c)
    keeper.set(false)
    await waitFor(() => c.casting().length === 0, t(5000), 'its views ended')
    expect(fromBridge(x, 'browser.closed').at(-1)).toMatchObject({ why: 'ended', reason: keeper.reason })
    expect(hellos(x)).toHaveLength(said)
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
    await waitFor(() => c.casting().length === 1, t(5000), 'the screencast: the view opened by itself')
    expect(fromBridge(x, 'browser.closed')).toHaveLength(1)
  })

  test('where the browser is looked for, an install goes into the Talos browsers folder; a Chrome the owner named is never installed over', () => {
    const env = { userHome: '/home/alex', testRoot: undefined, home: '/home/alex/talos/app' }
    const own = browserPlace({ ...env, browserChrome: undefined }, 'darwin', '/home/alex/talos/app')
    expect(own?.browsersDir).toBe('/home/alex/Library/Application Support/Talos/browsers')
    const named = browserPlace({ ...env, browserChrome: '/opt/chrome' }, 'darwin', '/home/alex/talos/app')
    expect(named?.browsersDir).toBeUndefined()
  })

  test('stopping the bridge ends the views and stops the browser', async () => {
    const { x, cdp: c, keeper } = await start()
    await openShown(x, c)
    await x.bridge.stop()
    expect(keeper.stopped).toBe(1)
    await waitFor(() => c.connections === 0, t(5000), 'Chrome let go')
  })

  test("only the bridge in the default folder takes the browser's own port; any other lets Chrome pick a free one", () => {
    const env = { userHome: '/home/alex', testRoot: undefined, browserChrome: '/opt/chrome' }
    const own = browserPlace({ ...env, home: '/home/alex/talos/app' }, 'darwin', '/home/alex/talos/app')
    expect(own?.port).toBe(BROWSER_PORT)
    const other = browserPlace({ ...env, home: '/tmp/sandbox' }, 'darwin', '/home/alex/talos/app')
    expect(other).toMatchObject({ port: 0, profileDir: '/tmp/sandbox/browser/profile' })
    const underTest = browserPlace(
      { ...env, home: '/home/alex/talos/app', testRoot: '/tmp/root' },
      'darwin',
      '/home/alex/talos/app',
    )
    expect(underTest?.port).toBe(0)
  })

  test('switched off, the bridge that owns the browser closes the one left running; no other bridge does', async () => {
    const env = { home: '/home/alex/talos/app', userHome: '/home/alex', testRoot: undefined, browserChrome: 'off' }
    const closed: number[] = []
    const make = (place: { port: number }) => ({ close: async () => void closed.push(place.port) })
    await closeSwitchedOff({ ...env, browserChrome: undefined }, make, 'darwin', env.home)
    await closeSwitchedOff({ ...env, home: '/tmp/sandbox' }, make, 'darwin', env.home)
    await closeSwitchedOff({ ...env, testRoot: '/tmp/root' }, make, 'darwin', env.home)
    expect(closed).toEqual([])
    await closeSwitchedOff(env, make, 'darwin', env.home)
    expect(closed).toEqual([BROWSER_PORT])
  })

  test('a bridge under test, on its own home, never starts a browser unasked', async () => {
    h = await startHarness()
    expect(h.bridge.ctx.browser).toBeUndefined()
    const id = vid()
    push(h, await openFrame(h, id))
    await waitFor(() => fromBridge(h as Harness, 'browser.closed').length === 1, t(5000), 'the answer')
    expect(fromBridge(h, 'browser.closed')[0]).toMatchObject({ view_id: id, why: 'refused' })
  })
})
