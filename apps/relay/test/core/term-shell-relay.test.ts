// The shell tier through the REAL relay hub (core/term.ts, piece 3). A shell is opened without a target, needs a Mac that lists
// term-shell/1, is one per account (a second open is answered `too_many`, and it counts among the 4 open views), takes `term.input`
// and `term.resize` only from the socket and device it is bound to, and is otherwise the same stream as a view: never stored,
// queued, replayed, pushed or sequenced; a lag, a close and the Mac going away work as they do for a view. Sockets are the
// replay driver's fakes on a fake clock.
import { b64urlEncode, TERM_SHELL_FEATURE, TERM_TYPE_FEATURE, TERM_VIEW_FEATURE } from '@talos-app/protocol'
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

const ALL = [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE, TERM_SHELL_FEATURE]
const termId = () => uid('tm_')
const keys = (s: string) => b64urlEncode(new TextEncoder().encode(s))

async function setup() {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: ALL })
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

describe('term.input and term.resize go to a shell bound to the sending socket and device', () => {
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
})
