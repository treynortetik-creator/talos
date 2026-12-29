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
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { frame, ofType, type Replay, sent, startReplay, uid } from './hub-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const viewId = () => uid('bv_')
const jpeg = (n: number) => b64urlEncode(new Uint8Array(n).fill(0x41))
const browserFrames = (r: Replay, name: string, from = 0) =>
  sent(r, name, from).filter((f) => String(f.type).startsWith('browser.'))

async function setup() {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: [BROWSER_VIEW_FEATURE] })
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
})

describe('a slow socket, and what the Mac refuses', () => {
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
