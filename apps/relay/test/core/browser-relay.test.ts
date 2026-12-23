// The browser panel's stream through the REAL relay hub (core/browser.ts, feature browser-view/1): a stream of its own beside the
// chat path, copied closely from the terminal's. The frames go between one app socket and the Mac and are never stored, replayed,
// pushed or given a sequence number. The hub, the router and the protocol's schemas are real; the sockets are the replay driver's
// fakes on a fake clock. The input rate limit is the router's own and is driven on the router alone (the hub's per-socket bucket
// delays frames before they get here).
import {
  BROWSER_OPEN_MAX_AGE_MS,
  BROWSER_SOCKET_BUFFER_MAX,
  BROWSER_VIEW_FEATURE,
  b64urlEncode,
  createDeviceKey,
  signOwnerFrame,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_OPEN_ANSWER_MS } from '../../src/core/browser.ts'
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
})
