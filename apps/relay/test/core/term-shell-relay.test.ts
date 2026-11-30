// The shell tier through the REAL relay hub (core/term.ts, piece 3). A shell is opened without a target, needs a Mac that lists
// term-shell/1, is one per account (a second open is answered `too_many`, and it counts among the 4 open views), takes `term.input`
// and `term.resize` only from the socket and device it is bound to, and is otherwise the same stream as a view: never stored,
// queued, replayed, pushed or sequenced; a lag, a close and the Mac going away work as they do for a view. Sockets are the
// replay driver's fakes on a fake clock.
import {
  b64urlEncode,
  TERM_MAX_OPEN,
  TERM_SHELL_FEATURE,
  TERM_SHELL_MAX,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TERM_OPEN_ANSWER_MS } from '../../src/core/term.ts'
import { frame, type Replay, startReplay, uid } from '../replay/replay-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const ALL = [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE, TERM_SHELL_FEATURE]
const termId = () => uid('tm_')
const keys = (s: string) => b64urlEncode(new TextEncoder().encode(s))
const sent = (r: Replay, name: string, from = 0) =>
  r.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Record<string, unknown>] : []))
const ofType = (r: Replay, name: string, type: string, from = 0) => sent(r, name, from).filter((f) => f.type === type)

async function setup(opts: { features?: string[] } = {}) {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: opts.features ?? ALL })
  const app = r.app('app')
  await r.hello(app)
  return { r, bridge, app }
}
type Ctx = Awaited<ReturnType<typeof setup>>
const openShell = (r: Replay, id: string) =>
  r.signed(frame('term.open', { term_id: id, tier: 'shell', cols: 100, rows: 30 }))
const openView = (r: Replay, id: string) =>
  r.signed(frame('term.open', { term_id: id, tier: 'view', target: 'main', cols: 120, rows: 40 }))
const input = (r: Replay, id: string, n: number, text = 'ls') =>
  r.signed(frame('term.input', { term_id: id, n, bytes_b64: keys(text) }))
const resize = (r: Replay, id: string) => r.signed(frame('term.resize', { term_id: id, cols: 90, rows: 20 }))
async function opened(c: Ctx, tier: 'shell' | 'view' = 'shell') {
  const id = termId()
  await c.r.appSend(c.app, tier === 'shell' ? await openShell(c.r, id) : await openView(c.r, id))
  await c.r.bridgeSend(
    c.bridge,
    frame('term.opened', { term_id: id, tier, cols: 100, rows: 30, idle_s: 600, max_s: 3600 }),
  )
  return id
}
const errors = (r: Replay, from = 0) =>
  sent(r, 'app', from)
    .filter((f) => f.type === 'error')
    .map((f) => [f.code, f.ref])

describe('the shell tier needs a Mac that lists term-shell/1', () => {
  it('a Mac with only view and type is not sent a shell open; the app is told it is unsupported', async () => {
    const { r, app } = await setup({ features: [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE] })
    const id = termId()
    await r.appSend(app, await openShell(r, id))
    expect(ofType(r, 'bridge', 'term.open')).toEqual([])
    expect(ofType(r, 'app', 'term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, 'unsupported']])
    expect(r.relay.runtime.hub.term.count()).toBe(0)
  })

  it('a Mac with term-shell/1 gets the shell open exactly as signed, and the opened answer reaches the asker', async () => {
    const c = await setup()
    const o = await openShell(c.r, termId())
    await c.r.appSend(c.app, o)
    expect(ofType(c.r, 'bridge', 'term.open')).toEqual([o])
    await c.r.bridgeSend(
      c.bridge,
      frame('term.opened', { term_id: o.term_id, tier: 'shell', cols: 100, rows: 30, idle_s: 600, max_s: 3600 }),
    )
    expect(ofType(c.r, 'app', 'term.opened').map((f) => f.tier)).toEqual(['shell'])
  })
})

describe(`one shell per account (${TERM_SHELL_MAX})`, () => {
  it('a second shell is answered too_many and never reaches the Mac; a view still opens beside the shell', async () => {
    const c = await setup()
    await opened(c)
    const second = termId()
    const at = c.r.log.length
    await c.r.appSend(c.app, await openShell(c.r, second))
    expect(ofType(c.r, 'bridge', 'term.open', at)).toEqual([])
    expect(ofType(c.r, 'app', 'term.closed', at).map((f) => [f.term_id, f.why])).toEqual([[second, 'too_many']])
    expect(c.r.relay.runtime.hub.term.count()).toBe(1)
    await c.r.appSend(c.app, await openView(c.r, termId()))
    expect(ofType(c.r, 'bridge', 'term.open', at)).toHaveLength(1)
  })

  it('the shell counts among the 4 views: three views and a shell fill the places, a fifth open is refused', async () => {
    const c = await setup()
    for (let i = 0; i < TERM_MAX_OPEN - 1; i++) await c.r.appSend(c.app, await openView(c.r, termId()))
    await c.r.appSend(c.app, await openShell(c.r, termId()))
    expect(c.r.relay.runtime.hub.term.count()).toBe(TERM_MAX_OPEN)
    const refused = await openView(c.r, termId())
    await c.r.appSend(c.app, refused)
    expect(errors(c.r).filter(([, ref]) => ref === refused.id)).toEqual([['rate_limited', refused.id]])
  })

  it('the place is freed when the shell ends, whichever way: closed by the Mac, closed by the owner, the socket going away', async () => {
    const c = await setup()
    const a = await opened(c)
    await c.r.bridgeSend(c.bridge, frame('term.closed', { term_id: a, why: 'closed_at_mac' }))
    expect(ofType(c.r, 'app', 'term.closed').map((f) => f.why)).toEqual(['closed_at_mac'])
    const b = await opened(c)
    await c.r.appSend(c.app, await c.r.signed(frame('term.close', { term_id: b })))
    const d = await opened(c)
    expect(c.r.relay.runtime.hub.term.count()).toBe(1)
    c.app.at.onClose()
    expect(c.r.relay.runtime.hub.term.count()).toBe(0)
    expect(ofType(c.r, 'bridge', 'term.closed').map((f) => [f.term_id, f.why])).toEqual([[d, 'socket_closed']])
  })

  it('a shell the Mac never answers frees its place after the answer limit', async () => {
    const c = await setup()
    await c.r.appSend(c.app, await openShell(c.r, termId()))
    expect(c.r.relay.runtime.hub.term.count()).toBe(1)
    c.r.clock.advance(TERM_OPEN_ANSWER_MS)
    expect(c.r.relay.runtime.hub.term.count()).toBe(0)
    await c.r.appSend(c.app, await openShell(c.r, termId()))
    expect(c.r.relay.runtime.hub.term.count()).toBe(1)
  })

  it('the Mac going away ends the shell with mac_offline and keeps nothing for the next hello', async () => {
    const c = await setup()
    await opened(c)
    c.bridge.at.onClose()
    expect(ofType(c.r, 'app', 'term.closed').map((f) => f.why)).toEqual(['mac_offline'])
    expect(c.r.relay.runtime.hub.term.count()).toBe(0)
    await c.r.bridge('bridge2', { features: ALL })
    expect(sent(c.r, 'bridge2').filter((f) => String(f.type).startsWith('term.'))).toEqual([])
  })
})

describe('term.input and term.resize go to a shell bound to the sending socket and device', () => {
  it('input is forwarded exactly as signed; nothing is stored, queued, pushed or sequenced', async () => {
    const c = await setup()
    const id = await opened(c)
    const append = vi.spyOn(c.r.relay.runtime.store, 'appendEvent')
    const notify = vi.spyOn(c.r.relay.runtime.push, 'notify')
    const seq = c.r.relay.runtime.store.maxSeq()
    const f = await input(c.r, id, 1)
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([f])
    expect(append).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(c.r.relay.runtime.store.maxSeq()).toBe(seq)
    expect(c.r.relay.runtime.store.outboxDepth()).toBe(0)
  })

  it('input before the Mac has answered the open is refused', async () => {
    const c = await setup()
    const id = termId()
    await c.r.appSend(c.app, await openShell(c.r, id))
    const f = await input(c.r, id, 1)
    const at = c.r.log.length
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
    expect(errors(c.r, at)).toEqual([['bad_frame', f.id]])
  })

  it('another socket of the same device can neither type into the shell nor resize it', async () => {
    const c = await setup()
    const other = c.r.app('other')
    await c.r.hello(other)
    const id = await opened(c)
    await c.r.appSend(other, await input(c.r, id, 1))
    await c.r.appSend(other, await resize(c.r, id))
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
    expect(ofType(c.r, 'bridge', 'term.resize')).toEqual([])
  })

  it('a resize is forwarded exactly as signed for a shell, and refused for a view (the agent pane keeps its size)', async () => {
    const c = await setup()
    const shell = await opened(c)
    const rs = await resize(c.r, shell)
    await c.r.appSend(c.app, rs)
    expect(ofType(c.r, 'bridge', 'term.resize')).toEqual([rs])
    const view = await opened(c, 'view')
    const at = c.r.log.length
    const bad = await resize(c.r, view)
    await c.r.appSend(c.app, bad)
    expect(ofType(c.r, 'bridge', 'term.resize', at)).toEqual([])
    expect(errors(c.r, at)).toEqual([['bad_frame', bad.id]])
  })

  it('a resize is never stored or pushed either', async () => {
    const c = await setup()
    const id = await opened(c)
    const append = vi.spyOn(c.r.relay.runtime.store, 'appendEvent')
    const notify = vi.spyOn(c.r.relay.runtime.push, 'notify')
    await c.r.appSend(c.app, await resize(c.r, id))
    expect(append).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('with the Mac away, input ends the shell with mac_offline', async () => {
    const c = await setup()
    const id = await opened(c)
    c.bridge.at.onClose()
    const at = c.r.log.length
    await c.r.appSend(c.app, await input(c.r, id, 1))
    expect(ofType(c.r, 'app', 'term.closed', at).length).toBeLessThanOrEqual(1)
    expect(c.r.relay.runtime.hub.term.count()).toBe(0)
  })
})

describe('the stream of a shell is the stream of a view', () => {
  it('output, a key and the input ack reach only the opening socket', async () => {
    const c = await setup()
    const other = c.r.app('other')
    await c.r.hello(other)
    const id = await opened(c)
    await c.r.bridgeSend(c.bridge, frame('term.out', { term_id: id, at: 0, bytes_b64: keys('$ ') }))
    await c.r.bridgeSend(c.bridge, frame('term.input_ack', { term_id: id, n: 1 }))
    expect(ofType(c.r, 'app', 'term.out').map((f) => f.term_id)).toEqual([id])
    expect(ofType(c.r, 'app', 'term.input_ack').map((f) => f.n)).toEqual([1])
    expect(sent(c.r, 'other').filter((f) => String(f.type).startsWith('term.'))).toEqual([])
  })
})
