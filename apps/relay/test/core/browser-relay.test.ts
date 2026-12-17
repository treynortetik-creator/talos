// The browser panel's stream through the REAL relay hub (core/browser.ts, feature browser-view/1): a stream of its own beside the
// chat path, copied closely from the terminal's. The frames go between one app socket and the Mac and are never stored, replayed,
// pushed or given a sequence number. The hub, the router and the protocol's schemas are real; the sockets are the replay driver's
// fakes on a fake clock. The input rate limit is the router's own and is driven on the router alone (the hub's per-socket bucket
// delays frames before they get here).
import {
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_INPUT_PER_S,
  BROWSER_MAX_OPEN,
  BROWSER_OPEN_MAX_AGE_MS,
  BROWSER_SOCKET_BUFFER_MAX,
  BROWSER_VIEW_FEATURE,
  BROWSER_WINDOW_FRAMES,
  b64urlEncode,
  createDeviceKey,
  signOwnerFrame,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_OPEN_ANSWER_MS, BrowserRouter } from '../../src/core/browser.ts'
import { frame, type Replay, startReplay, uid } from '../replay/replay-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const viewId = () => uid('bv_')
const jpeg = (n: number) => b64urlEncode(new Uint8Array(n).fill(0x41))
const sent = (r: Replay, name: string, from = 0) =>
  r.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Record<string, unknown>] : []))
const ofType = (r: Replay, name: string, type: string, from = 0) => sent(r, name, from).filter((f) => f.type === type)
const browserFrames = (r: Replay, name: string, from = 0) =>
  sent(r, name, from).filter((f) => String(f.type).startsWith('browser.'))

async function setup(opts: { features?: string[] } = {}) {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: opts.features ?? [BROWSER_VIEW_FEATURE] })
  const app = r.app('app')
  await r.hello(app)
  return { r, bridge, app }
}
type Rig = Awaited<ReturnType<typeof setup>>
const open = (r: Replay, id: string, extra: Record<string, unknown> = {}) =>
  r.signed(frame('browser.open', { view_id: id, max_w: 1280, max_h: 800, ...extra }))
const shot = (id: string, seq: number, bytes = 100) =>
  frame('browser.frame', {
    view_id: id,
    seq,
    tab_id: 'T1',
    w: 1280,
    h: 800,
    jpeg: jpeg(bytes),
    url: 'https://example.com/',
    title: 'Example',
  })
const click = (r: Replay, id: string, n: number) =>
  r.signed(frame('browser.input', { view_id: id, n, ev: { type: 'click', x: 1, y: 2, button: 'left', count: 1 } }))
const views = (x: Rig) => x.r.relay.runtime.hub.browser.count()

describe('the relay lists the feature', () => {
  // The relay's own list is at the old bridges' cap, so the word goes only to a Mac whose hello lists it, and to every app (what the
  // Mac itself lists is in presence.features, and can change while the app stays connected).
  it('ready names browser-view/1 to a Mac that lists it and to an app, and to no other socket', async () => {
    const { r } = await setup()
    const ready = (who: string) => sent(r, who).find((f) => f.type === 'ready') as { features: string[] }
    expect(ready('bridge').features).toContain(BROWSER_VIEW_FEATURE)
    expect(ready('app').features).toContain(BROWSER_VIEW_FEATURE)
    const plain = await r.bridge('plain', { features: [] })
    expect(plain.conn.closed).toBeNull()
    expect(ready('plain').features).not.toContain(BROWSER_VIEW_FEATURE)
  })

  it('ready names browser-click-mods/1 the same way: to an app, to a Mac that lists it, to no other socket', async () => {
    const { r } = await setup({ features: [BROWSER_VIEW_FEATURE, BROWSER_CLICK_MODS_FEATURE] })
    const ready = (who: string) => sent(r, who).find((f) => f.type === 'ready') as { features: string[] }
    expect(ready('bridge').features).toContain(BROWSER_CLICK_MODS_FEATURE)
    expect(ready('app').features).toContain(BROWSER_CLICK_MODS_FEATURE)
    await r.bridge('old', { features: [BROWSER_VIEW_FEATURE] })
    expect(ready('old').features).not.toContain(BROWSER_CLICK_MODS_FEATURE)
    await r.bridge('plain', { features: [] })
    expect(ready('plain').features).not.toContain(BROWSER_CLICK_MODS_FEATURE)
  })

  it('an app is told it even while its Mac does not list it, so a Mac that gains it later needs no new connection', async () => {
    const { r } = await setup({ features: [] })
    const ready = sent(r, 'app').find((f) => f.type === 'ready') as { features: string[] }
    expect(ready.features).toContain(BROWSER_VIEW_FEATURE)
  })
})

describe('a view through the relay is never stored, queued or pushed', () => {
  it('open, frames, credit, input and close touch no appendEvent, outbox, push or relay.seq, and reach the Mac as sent', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const append = vi.spyOn(r.relay.runtime.store, 'appendEvent')
    const notify = vi.spyOn(r.relay.runtime.push, 'notify')
    const seq = r.relay.runtime.store.maxSeq()
    const id = viewId()
    const o = await open(r, id)
    await r.appSend(app, o)
    expect(ofType(r, 'bridge', 'browser.open')).toEqual([o])
    await r.bridgeSend(bridge, shot(id, 1))
    await r.bridgeSend(
      bridge,
      frame('browser.tabs', { view_id: id, tabs: [{ tab_id: 'T1', url: 'about:blank', title: '', active: true }] }),
    )
    await r.appSend(app, frame('browser.ack', { view_id: id, upto: 1 }))
    const input = await click(r, id, 1)
    await r.appSend(app, input)
    const close = await r.signed(frame('browser.close', { view_id: id }))
    await r.appSend(app, close)
    expect(ofType(r, 'app', 'browser.frame')).toHaveLength(1)
    expect(ofType(r, 'app', 'browser.tabs')).toHaveLength(1)
    expect(ofType(r, 'bridge', 'browser.ack').map((f) => f.upto)).toEqual([1])
    expect(ofType(r, 'bridge', 'browser.input')).toEqual([input])
    expect(ofType(r, 'bridge', 'browser.close')).toEqual([close])
    expect(append).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(r.relay.runtime.store.maxSeq()).toBe(seq)
    expect(r.relay.runtime.store.outboxDepth()).toBe(0)
    for (const f of sent(r, 'app')) if (String(f.type).startsWith('browser.')) expect(f.relay).toBeUndefined()
    expect(views(x)).toBe(0)
  })

  it('nothing is re-sent to a bridge that says hello again, and the old id is no view', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    await r.bridgeSend(bridge, shot(id, 1))
    bridge.at.onClose()
    const again = await r.bridge('bridge2', { features: [BROWSER_VIEW_FEATURE] })
    expect(browserFrames(r, 'bridge2')).toEqual([])
    await r.appSend(app, frame('browser.ack', { view_id: id, upto: 1 }))
    await r.appSend(app, await click(r, id, 1))
    expect(browserFrames(r, 'bridge2')).toEqual([])
    expect(again.conn.closed).toBeNull()
  })
})

describe('installing the browser through the relay', () => {
  it('an open with install:true reaches the Mac as sent; its progress and its closed reach only the asking socket, never stored', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const other = r.app('other')
    await r.hello(other)
    const append = vi.spyOn(r.relay.runtime.store, 'appendEvent')
    const id = viewId()
    const o = await open(r, id, { install: true })
    await r.appSend(app, o)
    expect(ofType(r, 'bridge', 'browser.open')).toEqual([o])
    const mark = r.log.length
    await r.bridgeSend(bridge, frame('browser.install', { view_id: id, pct: 0 }))
    await r.bridgeSend(bridge, frame('browser.install', { view_id: id, pct: 55 }))
    expect(ofType(r, 'app', 'browser.install', mark).map((f) => f.pct)).toEqual([0, 55])
    expect(sent(r, 'other', mark)).toEqual([])
    // the first progress is an answer: the 30 s wait for the Mac's first word no longer ends the view
    expect(views(x)).toBe(1)
    await r.bridgeSend(bridge, frame('browser.closed', { view_id: id, why: 'refused', reason: 'Could not install.' }))
    expect(ofType(r, 'app', 'browser.closed', mark)).toMatchObject([{ reason: 'Could not install.' }])
    expect(views(x)).toBe(0)
    expect(append).not.toHaveBeenCalled()
  })

  it('the offer (browser.install with installable_mb) then the closed both reach the asker in that order, and the offer counts as the answer', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const mark = r.log.length
    await r.bridgeSend(bridge, frame('browser.install', { view_id: id, pct: 0, installable_mb: 202 }))
    // answered: the 30 s wait is over and the view is still the relay's until the closed arrives
    expect(views(x)).toBe(1)
    await r.bridgeSend(bridge, frame('browser.closed', { view_id: id, why: 'refused', reason: 'Not installed.' }))
    expect(browserFrames(r, 'app', mark).map((f) => f.type)).toEqual(['browser.install', 'browser.closed'])
    expect(ofType(r, 'app', 'browser.install', mark)[0]).toMatchObject({ installable_mb: 202 })
    expect(ofType(r, 'app', 'browser.closed', mark)[0]).not.toHaveProperty('installable_mb')
    expect(views(x)).toBe(0)
  })

  it('a browser.install for an id nobody opened is dropped', async () => {
    const x = await setup()
    const { r, bridge } = x
    const mark = r.log.length
    await r.bridgeSend(bridge, frame('browser.install', { view_id: viewId(), pct: 10 }))
    expect(sent(r, 'app', mark)).toEqual([])
  })
})

describe("the socket's general frame budget does not hold back the browser", () => {
  it('a long run of credits and inputs is passed on at once, not paced at the 30 a second of every other frame', async () => {
    const x = await setup()
    const { r, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const at = r.log.length
    const total = 150 // past the burst of 60 that paces every other frame
    for (let i = 1; i <= total; i++) app.at.onMessage(JSON.stringify(frame('browser.ack', { view_id: id, upto: i })))
    await vi.waitFor(() => expect(ofType(r, 'bridge', 'browser.ack', at)).toHaveLength(total))
  })
})

describe('frames go only to the socket that opened the view', () => {
  it('another socket of the same device hears nothing and cannot ack, send input or close it', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const other = r.app('other')
    await r.hello(other)
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const mark = r.log.length
    await r.bridgeSend(bridge, shot(id, 1))
    expect(ofType(r, 'app', 'browser.frame', mark)).toHaveLength(1)
    expect(sent(r, 'other', mark)).toEqual([])
    const at = r.log.length
    await r.appSend(other, frame('browser.ack', { view_id: id, upto: 1 }))
    await r.appSend(other, await click(r, id, 1))
    await r.appSend(other, await r.signed(frame('browser.close', { view_id: id })))
    expect(browserFrames(r, 'bridge', at)).toEqual([])
    expect(
      sent(r, 'other', at)
        .filter((f) => f.type === 'error')
        .map((f) => f.code),
    ).toEqual(['bad_frame', 'bad_frame'])
    expect(views(x)).toBe(1)
  })

  it('a frame from the Mac for an id nobody opened is dropped, and a second open of an id in use is refused', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const mark = r.log.length
    await r.bridgeSend(bridge, shot(viewId(), 1))
    await r.bridgeSend(bridge, frame('browser.closed', { view_id: viewId(), why: 'ended' }))
    expect(sent(r, 'app', mark)).toEqual([])
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const at = r.log.length
    await r.appSend(app, await open(r, id))
    expect(
      sent(r, 'app', at)
        .filter((f) => f.type === 'error')
        .map((f) => f.code),
    ).toEqual(['bad_frame'])
    expect(ofType(r, 'bridge', 'browser.open')).toHaveLength(1)
  })
})

describe('another device cannot touch a view it did not open', () => {
  it('close and input from a second device, signed by its own key, are refused and reach nothing', async () => {
    const x = await setup()
    const { r, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const other = await createDeviceKey()
    const b = r.app('b', { deviceId: other.deviceId })
    await r.hello(b, { device_id: other.deviceId })
    const sign = (f: Record<string, unknown>) =>
      signOwnerFrame({ ...f, device_id: other.deviceId }, other.privateKey) as Promise<Record<string, unknown>>
    const at = r.log.length
    await r.appSend(b, await sign(frame('browser.close', { view_id: id })))
    const ev = { type: 'click', x: 1, y: 2, button: 'left', count: 1 }
    await r.appSend(b, await sign(frame('browser.input', { view_id: id, n: 1, ev })))
    expect(
      sent(r, 'b', at)
        .filter((f) => f.type === 'error')
        .map((f) => f.code),
    ).toEqual(['bad_frame', 'bad_frame'])
    expect(browserFrames(r, 'bridge', at)).toEqual([])
    expect(views(x)).toBe(1)
    // control: the same second device opens a view of its own
    const own = viewId()
    await r.appSend(b, await sign(frame('browser.open', { view_id: own, max_w: 1280, max_h: 800 })))
    expect(ofType(r, 'bridge', 'browser.open', at).map((f) => f.view_id)).toEqual([own])
  })
})

describe(`at most ${BROWSER_MAX_OPEN} views open at once`, () => {
  it('the next open is refused, not forwarded and not counted; closing one makes room', async () => {
    const x = await setup()
    const { r, app } = x
    const ids = [viewId(), viewId(), viewId()]
    for (const id of ids) await r.appSend(app, await open(r, id))
    expect(ofType(r, 'bridge', 'browser.open')).toHaveLength(BROWSER_MAX_OPEN)
    expect(ofType(r, 'app', 'browser.closed').map((f) => [f.view_id, f.why])).toEqual([[ids[2], 'refused']])
    expect(views(x)).toBe(BROWSER_MAX_OPEN)
    await r.appSend(app, await r.signed(frame('browser.close', { view_id: ids[0] })))
    await r.appSend(app, await open(r, viewId()))
    expect(ofType(r, 'bridge', 'browser.open')).toHaveLength(BROWSER_MAX_OPEN + 1)
  })
})

describe('input: at most 60 a second per socket', () => {
  function router() {
    const clock = fakeClock('2026-11-27T10:00:00.000Z')
    const toBridge: Record<string, unknown>[] = []
    const errs: Array<{ code: string; ref: string }> = []
    const rt = new BrowserRouter({
      clock,
      log: { debug() {}, info() {}, warn() {}, error() {}, child: () => rt as never } as never,
      bridgeOnline: () => true,
      bridgeHas: () => true,
      sendBridge: (f) => void toBridge.push(f),
      sendToApp: () => true,
      appError: (_s, code, _m, ref) => void errs.push({ code, ref }),
      buffered: () => 0,
    })
    const id = viewId()
    const ts = () => new Date(clock.now()).toISOString()
    rt.onApp('s1', 'd1', { id: uid(), type: 'browser.open', view_id: id, ts: ts() }, { type: 'browser.open' })
    let k = 0
    const input = (socketId = 's1') =>
      rt.onApp(
        socketId,
        'd1',
        { id: `in${++k}`, type: 'browser.input', view_id: id, ts: ts() },
        { type: 'browser.input', n: k },
      )
    return { clock, toBridge, errs, input }
  }
  const inputs = (x: ReturnType<typeof router>) => x.toBridge.filter((f) => f.type === 'browser.input')

  it('the 61st in one second is rate_limited and not forwarded; a second later it goes again', () => {
    const x = router()
    for (let i = 0; i < BROWSER_INPUT_PER_S; i++) x.input()
    expect(x.errs).toEqual([])
    x.input()
    expect(x.errs.map((e) => [e.code, e.ref])).toEqual([['rate_limited', `in${BROWSER_INPUT_PER_S + 1}`]])
    expect(inputs(x)).toHaveLength(BROWSER_INPUT_PER_S)
    x.clock.advance(1001)
    x.input()
    expect(inputs(x)).toHaveLength(BROWSER_INPUT_PER_S + 1)
  })
})

describe('a slow viewer: the lag close', () => {
  it(`a socket with more than ${BROWSER_SOCKET_BUFFER_MAX} bytes waiting gets browser.closed{lag}, the Mac is told, the view is over`, async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const other = r.app('other')
    await r.hello(other)
    const id = viewId()
    await r.appSend(app, await open(r, id))
    await r.bridgeSend(bridge, shot(id, 1))
    app.conn.buffered = BROWSER_SOCKET_BUFFER_MAX
    await r.bridgeSend(bridge, shot(id, 2)) // exactly at the limit: still goes
    expect(ofType(r, 'app', 'browser.frame')).toHaveLength(2)
    await r.appSend(app, frame('browser.ack', { view_id: id, upto: 2 }))
    app.conn.buffered = BROWSER_SOCKET_BUFFER_MAX + 1
    const mark = r.log.length
    await r.bridgeSend(bridge, shot(id, 3))
    await r.bridgeSend(bridge, shot(id, 4))
    expect(ofType(r, 'app', 'browser.frame', mark)).toEqual([])
    expect(ofType(r, 'app', 'browser.closed', mark).map((f) => f.why)).toEqual(['lag'])
    expect(ofType(r, 'bridge', 'browser.closed', mark).map((f) => [f.view_id, f.why])).toEqual([[id, 'lag']])
    expect(sent(r, 'other', mark)).toEqual([])
    expect(app.conn.closed).toBeNull()
    expect(views(x)).toBe(0)
  })

  it(`a Mac that sends past ${BROWSER_WINDOW_FRAMES} unacked frames is a lag; an ack gives the credit back`, async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    for (let s = 1; s <= BROWSER_WINDOW_FRAMES; s++) await r.bridgeSend(bridge, shot(id, s))
    await r.appSend(app, frame('browser.ack', { view_id: id, upto: 2 }))
    await r.bridgeSend(bridge, shot(id, 4)) // one slot free after the ack
    expect(ofType(r, 'app', 'browser.frame')).toHaveLength(4)
    expect(ofType(r, 'app', 'browser.closed')).toEqual([])
    await r.bridgeSend(bridge, shot(id, 5))
    await r.bridgeSend(bridge, shot(id, 6)) // 3, 4, 5 and 6 unacked: past the window
    expect(ofType(r, 'app', 'browser.closed').map((f) => f.why)).toEqual(['lag'])
    expect(views(x)).toBe(0)
  })

  it('more than 512 KiB of unacked pictures is a lag, with fewer than the window of frames', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    // control: three 170 KiB pictures (510 KiB) are inside the window
    for (let s = 1; s <= 3; s++) await r.bridgeSend(bridge, shot(id, s, 170 * 1024))
    expect(ofType(r, 'app', 'browser.closed')).toEqual([])
    await r.appSend(app, frame('browser.ack', { view_id: id, upto: 3 }))
    // two 180 KiB pictures fit (360 KiB), a third (540 KiB) does not, though only three frames are out
    await r.bridgeSend(bridge, shot(id, 4, 180 * 1024))
    await r.bridgeSend(bridge, shot(id, 5, 180 * 1024))
    expect(ofType(r, 'app', 'browser.closed')).toEqual([])
    await r.bridgeSend(bridge, shot(id, 6, 180 * 1024))
    expect(ofType(r, 'app', 'browser.closed').map((f) => f.why)).toEqual(['lag'])
    expect(ofType(r, 'app', 'browser.frame')).toHaveLength(5)
  })
})

describe('max age: a signed open or input older than two minutes (or that far ahead) goes nowhere', () => {
  it('a stale open is refused, a fresh one is not (control), and nothing reaches the Mac', async () => {
    const x = await setup()
    const { r, app } = x
    const fresh = viewId()
    await r.appSend(app, await open(r, fresh))
    expect(ofType(r, 'bridge', 'browser.open')).toHaveLength(1)
    await r.bridgeSend(x.bridge, shot(fresh, 1)) // answered, so the answer timer leaves it
    r.clock.advance(BROWSER_OPEN_MAX_AGE_MS + 1000)
    const stale = viewId()
    const mark = r.log.length
    await r.appSend(app, await open(r, stale))
    expect(ofType(r, 'bridge', 'browser.open', mark)).toEqual([])
    expect(ofType(r, 'app', 'browser.closed', mark).map((f) => [f.view_id, f.why])).toEqual([[stale, 'refused']])
    expect(views(x)).toBe(1)
  })

  it('an open dated ahead is refused too', async () => {
    const x = await setup()
    const { r, app } = x
    const id = viewId()
    const ahead = new Date(Date.parse(String(frame('x').ts)) + BROWSER_OPEN_MAX_AGE_MS + 5000).toISOString()
    await r.appSend(app, await open(r, id, { ts: ahead }))
    expect(ofType(r, 'bridge', 'browser.open')).toEqual([])
    expect(ofType(r, 'app', 'browser.closed').map((f) => f.why)).toEqual(['refused'])
  })

  it('a stale input is refused and not forwarded', async () => {
    const x = await setup()
    const { r, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const old = await click(r, id, 1)
    r.clock.advance(BROWSER_OPEN_MAX_AGE_MS + 1000)
    const mark = r.log.length
    await r.appSend(app, old)
    expect(ofType(r, 'bridge', 'browser.input', mark)).toEqual([])
    expect(
      sent(r, 'app', mark)
        .filter((f) => f.type === 'error')
        .map((f) => f.ref),
    ).toEqual([old.id])
  })
})

describe('the ends of a view', () => {
  it('when the viewing socket closes the Mac is told browser.closed{gone} for each of its views', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const a = viewId()
    const b = viewId()
    await r.appSend(app, await open(r, a))
    await r.appSend(app, await open(r, b))
    await r.bridgeSend(bridge, shot(a, 1))
    app.at.onClose()
    expect(
      ofType(r, 'bridge', 'browser.closed')
        .map((f) => [f.view_id, f.why])
        .sort(),
    ).toEqual(
      [
        [a, 'gone'],
        [b, 'gone'],
      ].sort(),
    )
    expect(views(x)).toBe(0)
  })

  it('when the Mac goes away every view ends and its socket hears browser.closed{gone}', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    bridge.at.onClose()
    expect(ofType(r, 'app', 'browser.closed').map((f) => [f.view_id, f.why])).toEqual([[id, 'gone']])
    expect(views(x)).toBe(0)
  })

  it('a bridge whose hello lacks browser-view/1 is never sent a browser frame: the app hears refused', async () => {
    const x = await setup({ features: [] })
    const { r, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    expect(browserFrames(r, 'bridge')).toEqual([])
    expect(ofType(r, 'app', 'browser.closed').map((f) => [f.view_id, f.why])).toEqual([[id, 'refused']])
    expect(views(x)).toBe(0)
  })

  it('with the Mac away the open answers mac_offline and counts nothing', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    bridge.at.onClose()
    const mark = r.log.length
    await r.appSend(app, await open(r, viewId()))
    expect(
      sent(r, 'app', mark)
        .filter((f) => f.type === 'error')
        .map((f) => f.code),
    ).toEqual(['mac_offline'])
    expect(views(x)).toBe(0)
  })

  it("the Mac's words for why there is no browser reach the opener as they were sent", async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    const reason = 'Chrome for Testing is not installed on this computer.'
    await r.bridgeSend(bridge, frame('browser.closed', { view_id: id, why: 'refused', reason }))
    expect(ofType(r, 'app', 'browser.closed').map((f) => [f.view_id, f.why, f.reason])).toEqual([
      [id, 'refused', reason],
    ])
    expect(views(x)).toBe(0)
  })

  it('browser.closed from the Mac reaches the opener and ends the view; an app-sent close ends it at the relay', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    await r.bridgeSend(bridge, frame('browser.closed', { view_id: id, why: 'ended' }))
    expect(ofType(r, 'app', 'browser.closed').map((f) => f.why)).toEqual(['ended'])
    expect(views(x)).toBe(0)
    const id2 = viewId()
    await r.appSend(app, await open(r, id2))
    await r.appSend(app, await r.signed(frame('browser.close', { view_id: id2 })))
    expect(views(x)).toBe(0)
  })
})

describe('an error the Mac sends about a browser frame is never stored as a message', () => {
  it('a refused open and a refused input reach the asker and are not stored', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const id = viewId()
    const o = await open(r, id)
    await r.appSend(app, o)
    const input = await click(r, id, 1)
    await r.appSend(app, input)
    const append = vi.spyOn(r.relay.runtime.store, 'appendEvent')
    const seq = r.relay.runtime.store.maxSeq()
    const at = r.log.length
    for (const ref of [o.id, input.id])
      await r.bridgeSend(bridge, frame('error', { ref, code: 'sig_invalid', message: 'refused' }))
    expect(append).not.toHaveBeenCalled()
    expect(r.relay.runtime.store.maxSeq()).toBe(seq)
    expect(
      sent(r, 'app', at)
        .filter((f) => f.type === 'error')
        .map((f) => f.ref),
    ).toEqual([o.id, input.id])
  })

  it('an open the Mac refuses frees its place: the cap does not leak', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    const first = await open(r, viewId())
    await r.appSend(app, first)
    await r.appSend(app, await open(r, viewId()))
    expect(views(x)).toBe(BROWSER_MAX_OPEN)
    await r.bridgeSend(bridge, frame('error', { ref: first.id, code: 'sig_invalid', message: 'refused' }))
    expect(views(x)).toBe(1)
    const again = await open(r, viewId())
    await r.appSend(app, again)
    expect(ofType(r, 'bridge', 'browser.open').map((f) => f.id)).toContain(again.id)
    expect(ofType(r, 'app', 'browser.closed')).toEqual([])
    expect(views(x)).toBe(BROWSER_MAX_OPEN)
  })
})

describe('an open the Mac never answers', () => {
  it(`frees its place after ${BROWSER_OPEN_ANSWER_MS} ms: the page hears refused and the Mac that the viewer is gone`, async () => {
    const x = await setup()
    const { r, app } = x
    const id = viewId()
    await r.appSend(app, await open(r, id))
    r.clock.advance(BROWSER_OPEN_ANSWER_MS - 1)
    expect(views(x)).toBe(1)
    expect(ofType(r, 'app', 'browser.closed')).toEqual([])
    r.clock.advance(1)
    expect(views(x)).toBe(0)
    expect(ofType(r, 'app', 'browser.closed').map((f) => [f.view_id, f.why])).toEqual([[id, 'refused']])
    expect(ofType(r, 'bridge', 'browser.closed').map((f) => [f.view_id, f.why])).toEqual([[id, 'refused']])
  })

  it('a view the Mac has answered (a picture) is not timed out', async () => {
    const x = await setup()
    const { r, bridge, app } = x
    await r.appSend(app, await open(r, viewId()))
    const id = viewId()
    await r.appSend(app, await open(r, id))
    await r.bridgeSend(bridge, shot(id, 1))
    r.clock.advance(BROWSER_OPEN_ANSWER_MS * 2)
    expect(views(x)).toBe(1) // the unanswered one went, the answered one stays
    expect(ofType(r, 'app', 'browser.closed')).toHaveLength(1)
  })
})
