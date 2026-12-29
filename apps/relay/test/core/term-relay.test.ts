// The remote terminal's view through the REAL relay hub (core/term.ts): a stream of its own beside the chat path. The frames go between one app socket and the Mac and are never stored, replayed, pushed or given a sequence number. The hub, the router and the protocol's schemas are real; the sockets are the replay driver's fakes on a fake clock.
import { b64urlEncode, TERM_VIEW_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { frame, ofType, type Replay, START_ISO, sent, startReplay, uid } from './hub-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const termId = () => uid('tm_')
const text = (n: number) => b64urlEncode(new Uint8Array(n).fill(0x61))

/** A relay with the Mac listing term-view/1, and one pinned app socket that has said hello. */
async function setup() {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: [TERM_VIEW_FEATURE] })
  const app = r.app('app')
  await r.hello(app)
  return { r, bridge, app }
}
const open = (r: Replay, id: string, extra: Record<string, unknown> = {}) =>
  r.signed(frame('term.open', { term_id: id, tier: 'view', target: 'main', cols: 120, rows: 40, ...extra }))
/** The Mac's answer to an open: term.opened, then the keyframe. */
async function accepted(r: Replay, bridge: NonNullable<Awaited<ReturnType<typeof setup>>['bridge']>, id: string) {
  await r.bridgeSend(
    bridge,
    frame('term.opened', { term_id: id, tier: 'view', cols: 120, rows: 40, idle_s: 600, max_s: 3600 }),
  )
  await r.bridgeSend(bridge, frame('term.key', { term_id: id, at: 0, bytes_b64: text(10) }))
}

describe('a view through the relay is never stored, queued or pushed', () => {
  it('open, output, credit, resume and close touch no appendEvent, outbox, push or relay.seq', async () => {
    const { r, bridge, app } = await setup()
    const append = vi.spyOn(r.relay.runtime.store, 'appendEvent')
    const notify = vi.spyOn(r.relay.runtime.push, 'notify')
    const seq = r.relay.runtime.store.maxSeq()
    const id = termId()
    await r.appSend(app, await open(r, id))
    await accepted(r, bridge, id)
    await r.bridgeSend(bridge, frame('term.out', { term_id: id, at: 10, bytes_b64: text(100) }))
    await r.appSend(app, frame('term.ack', { term_id: id, upto: 110 }))
    await r.appSend(app, await r.signed(frame('term.resume', { term_id: id, from: 110 })))
    await r.appSend(app, await r.signed(frame('term.close', { term_id: id })))
    expect(append).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(r.relay.runtime.store.maxSeq()).toBe(seq)
    expect(r.relay.runtime.store.outboxDepth()).toBe(0)
    // the frames the app got carry no relay block (no seq, no received_at)
    const got = sent(r, 'app').filter((f) => String(f.type).startsWith('term.'))
    expect(got.map((f) => f.type)).toEqual(expect.arrayContaining(['term.opened', 'term.out']))
    for (const f of got) expect(f.relay).toBeUndefined()
    for (const type of ['term.ack', 'term.resume', 'term.close']) expect(ofType(r, 'bridge', type)).toHaveLength(1)
    // control: this spy does see a stored frame
    const message = {
      id: uid('m_'),
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: 'hi',
      created_at: START_ISO,
    }
    await r.bridgeSend(bridge, frame('reply', { message }))
    expect(r.relay.runtime.store.maxSeq()).toBeGreaterThan(seq)
    expect(append).toHaveBeenCalled()
  })
})

describe('output goes only to the socket that opened the view', () => {
  it('another socket of the same device hears nothing, and cannot send credit, resume or close for it', async () => {
    const { r, bridge, app } = await setup()
    const other = r.app('other')
    await r.hello(other)
    const id = termId()
    await r.appSend(app, await open(r, id))
    await accepted(r, bridge, id)
    const mark = r.log.length
    await r.bridgeSend(bridge, frame('term.out', { term_id: id, at: 10, bytes_b64: text(5) }))
    expect(ofType(r, 'app', 'term.out', mark)).toHaveLength(1)
    expect(sent(r, 'other', mark)).toEqual([])
    // the other socket's credit, resume and close for that id are dropped, and never reach the Mac
    const at = r.log.length
    await r.appSend(other, frame('term.ack', { term_id: id, upto: 15 }))
    await r.appSend(other, await r.signed(frame('term.resume', { term_id: id, from: 0 })))
    await r.appSend(other, await r.signed(frame('term.close', { term_id: id })))
    expect(sent(r, 'bridge', at).filter((f) => String(f.type).startsWith('term.'))).toEqual([])
    expect(r.relay.runtime.hub.term.count()).toBe(1)
  })
})
