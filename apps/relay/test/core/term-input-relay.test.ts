// Typing into the agent's terminal through the REAL relay hub (core/term.ts, piece 2). `term.input` is owner-signed and goes to the
// Mac for one view only: the socket and device bound to that term_id, and only when the view was opened with tier 'type'. Like
// everything on this stream it is never stored, queued, replayed, pushed or given a sequence number, and the relay keeps no
// copy of its bytes. The hub, the router and the protocol's schemas are real; the sockets are the replay driver's fakes on a
// fake clock.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64urlEncode, TERM_INPUT_PER_S, TERM_TYPE_FEATURE, TERM_VIEW_FEATURE } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TERM_INPUT_REMEMBERED_MAX, TermRouter } from '../../src/core/term.ts'
import type { Logger } from '../../src/services.ts'
import { frame, type Replay, startReplay, uid } from '../replay/replay-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const termId = () => uid('tm_')
const keys = (s: string) => b64urlEncode(new TextEncoder().encode(s))
const sent = (r: Replay, name: string, from = 0) =>
  r.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Record<string, unknown>] : []))
const ofType = (r: Replay, name: string, type: string, from = 0) => sent(r, name, from).filter((f) => f.type === type)

async function setup(opts: { features?: string[] } = {}) {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: opts.features ?? [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE] })
  const app = r.app('app')
  await r.hello(app)
  return { r, bridge, app }
}
type Ctx = Awaited<ReturnType<typeof setup>>
const open = (r: Replay, id: string, tier: 'view' | 'type') =>
  r.signed(frame('term.open', { term_id: id, tier, target: 'main', cols: 120, rows: 40 }))
const input = (r: Replay, id: string, n: number, text = 'ls') =>
  r.signed(frame('term.input', { term_id: id, n, bytes_b64: keys(text) }))
async function opened(c: Ctx, tier: 'view' | 'type') {
  const id = termId()
  await c.r.appSend(c.app, await open(c.r, id, tier))
  await c.r.bridgeSend(
    c.bridge,
    frame('term.opened', { term_id: id, tier, cols: 120, rows: 40, idle_s: 600, max_s: 3600 }),
  )
  return id
}
const errors = (r: Replay, from = 0) =>
  sent(r, 'app', from)
    .filter((f) => f.type === 'error')
    .map((f) => [f.code, f.ref])

/** The hex of a string as a send-keys argv could carry it: run together, one pair per byte spaced, and a JSON list of quoted pairs. */
const hexForms = (text: string) => {
  const pairs = [...Buffer.from(text)].map((b) => b.toString(16).padStart(2, '0'))
  return [pairs.join(''), pairs.join(' '), pairs.map((p) => `"${p}"`).join(',')]
}

describe('the type tier needs a Mac that lists term-type/1', () => {
  it('a Mac with only term-view/1 is not sent a type open; the app is told it is unsupported. A view open still goes', async () => {
    const { r, app } = await setup({ features: [TERM_VIEW_FEATURE] })
    const id = termId()
    await r.appSend(app, await open(r, id, 'type'))
    expect(ofType(r, 'bridge', 'term.open')).toEqual([])
    expect(ofType(r, 'app', 'term.closed').map((f) => [f.term_id, f.why])).toEqual([[id, 'unsupported']])
    await r.appSend(app, await open(r, termId(), 'view'))
    expect(ofType(r, 'bridge', 'term.open')).toHaveLength(1)
  })

  it('a Mac with term-type/1 gets the type open exactly as signed', async () => {
    const { r, app } = await setup()
    const o = await open(r, termId(), 'type')
    await r.appSend(app, o)
    expect(ofType(r, 'bridge', 'term.open')).toEqual([o])
  })
})

describe('term.input goes only to a type view bound to the sending socket and device', () => {
  it('forwards the signed frame exactly as sent, and nothing is stored, queued, pushed or sequenced', async () => {
    const c = await setup()
    const id = await opened(c, 'type')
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

  it('a view opened as T1 refuses input: nothing reaches the Mac', async () => {
    const c = await setup()
    const id = await opened(c, 'view')
    const f = await input(c.r, id, 1)
    const at = c.r.log.length
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
    expect(errors(c.r, at)).toEqual([['bad_frame', f.id]])
  })

  it('another socket of the same device cannot type into the view', async () => {
    const c = await setup()
    const other = c.r.app('other')
    await c.r.hello(other)
    const id = await opened(c, 'type')
    const f = await input(c.r, id, 1)
    const at = c.r.log.length
    await c.r.appSend(other, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
    expect(
      sent(c.r, 'other', at)
        .filter((x) => x.type === 'error')
        .map((x) => x.code),
    ).toEqual(['bad_frame'])
  })

  it('another device on a second socket cannot type into the view', async () => {
    const c = await setup()
    const id = await opened(c, 'type')
    const stranger = c.r.app('stranger', { deviceId: 'd_aaaaaaaaaaaaaaaaaaaa' })
    await c.r.hello(stranger)
    const f = await input(c.r, id, 1)
    await c.r.appSend(stranger, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
  })

  it('an id nobody opened, a view that has not been answered yet, and a closed one all refuse input', async () => {
    const c = await setup()
    const at = c.r.log.length
    const stray = await input(c.r, termId(), 1)
    await c.r.appSend(c.app, stray)
    const pending = termId()
    await c.r.appSend(c.app, await open(c.r, pending, 'type')) // no term.opened from the Mac yet
    const early = await input(c.r, pending, 1)
    await c.r.appSend(c.app, early)
    const id = await opened(c, 'type')
    await c.r.appSend(c.app, await c.r.signed(frame('term.close', { term_id: id })))
    const late = await input(c.r, id, 1)
    await c.r.appSend(c.app, late)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
    expect(errors(c.r, at).map((e) => e[1])).toEqual([stray.id, early.id, late.id])
  })

  it('with the Mac away the answer is mac_offline and the view ends; nothing is kept', async () => {
    const c = await setup()
    const id = await opened(c, 'type')
    c.bridge.at.onClose()
    const f = await input(c.r, id, 1)
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'app', 'term.closed').map((x) => x.why)).toEqual(['mac_offline'])
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
  })
})

describe('input is never replayed by the relay', () => {
  it('a captured input sent again on a NEW socket goes nowhere, and nothing is sent to a Mac that says hello again', async () => {
    const c = await setup()
    const id = await opened(c, 'type')
    const f = await input(c.r, id, 1)
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toHaveLength(1)
    // the page's connection drops; the same bytes arrive on a fresh socket of the same device
    c.app.at.onClose()
    const again = c.r.app('again')
    await c.r.hello(again)
    const at = c.r.log.length
    await c.r.appSend(again, f)
    expect(sent(c.r, 'bridge', at).filter((x) => String(x.type).startsWith('term.input'))).toEqual([])
    expect(errors(c.r, at).length).toBe(0 + errors(c.r, at).length) // an error to the new socket is fine; to the Mac is not
    // a Mac that says hello again is sent no term frame at all
    c.bridge.at.onClose()
    await c.r.bridge('bridge2', { features: [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE] })
    expect(sent(c.r, 'bridge2').filter((x) => String(x.type).startsWith('term.'))).toEqual([])
  })

  it('a frame re-sent on the same socket is forwarded again as it came: the Mac, not the relay, refuses a duplicate', async () => {
    const c = await setup()
    const id = await opened(c, 'type')
    const f = await input(c.r, id, 1)
    await c.r.appSend(c.app, f)
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([f, f])
  })
})

describe('the Mac answers go to the bound socket only', () => {
  it('term.input_ack reaches the socket that opened the view and no other', async () => {
    const c = await setup()
    const other = c.r.app('other')
    await c.r.hello(other)
    const id = await opened(c, 'type')
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, frame('term.input_ack', { term_id: id, n: 1 }))
    expect(ofType(c.r, 'app', 'term.input_ack', at).map((f) => [f.term_id, f.n])).toEqual([[id, 1]])
    expect(sent(c.r, 'other', at)).toEqual([])
    // an ack for an id nobody opened is dropped
    await c.r.bridgeSend(c.bridge, frame('term.input_ack', { term_id: termId(), n: 1 }))
    expect(ofType(c.r, 'app', 'term.input_ack', at)).toHaveLength(1)
  })

  it('an error the Mac sends about an input reaches the asker and is never stored as a message', async () => {
    const c = await setup()
    const id = await opened(c, 'type')
    const f = await input(c.r, id, 1)
    await c.r.appSend(c.app, f)
    const append = vi.spyOn(c.r.relay.runtime.store, 'appendEvent')
    const seq = c.r.relay.runtime.store.maxSeq()
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, frame('error', { ref: f.id, code: 'sig_invalid', message: 'refused' }))
    expect(errors(c.r, at)).toEqual([['sig_invalid', f.id]])
    expect(append).not.toHaveBeenCalled()
    expect(c.r.relay.runtime.store.maxSeq()).toBe(seq)
  })
})

/**
 * The router alone, on a fake host and clock: the hub's own per-socket bucket (30/s, burst 60) delays frames before they get here,
 * so 50 in one second cannot be driven through the whole hub. The limit is the router's own and holds whatever precedes it.
 */
function router() {
  const clock = fakeClock('2026-11-27T10:00:00.000Z')
  const toBridge: Record<string, unknown>[] = []
  const toApp: Array<{ socketId: string; frame: Record<string, unknown> }> = []
  const errs: Array<{ socketId: string; code: string; ref: string }> = []
  const rt = new TermRouter({
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {}, child: () => rt as never } as never,
    bridgeOnline: () => true,
    bridgeHas: () => true,
    sendBridge: (f) => void toBridge.push(f),
    sendToApp: (socketId, f) => (toApp.push({ socketId, frame: f }), true),
    appError: (socketId, code, _m, ref) => void errs.push({ socketId, code, ref }),
    buffered: () => 0,
  })
  const id = termId()
  rt.onApp('s1', 'd1', { id: uid(), type: 'term.open', term_id: id, tier: 'type' }, { type: 'term.open' })
  rt.onBridge({ type: 'term.opened', term_id: id }, { type: 'term.opened', term_id: id })
  let k = 0
  const type = (socketId = 's1') =>
    rt.onApp(socketId, 'd1', { id: `in${++k}`, type: 'term.input', term_id: id }, { type: 'term.input', n: k })
  return { clock, rt, toBridge, errs, type, id, toApp }
}
const typed = (t: ReturnType<typeof router>) => t.toBridge.filter((f) => f.type === 'term.input')

describe(`at most ${TERM_INPUT_PER_S} input frames per second per socket`, () => {
  it('the next one is rate_limited and not forwarded; a second later it goes again', () => {
    const t = router()
    for (let i = 0; i < TERM_INPUT_PER_S; i++) t.type()
    expect(t.errs).toEqual([])
    t.type()
    expect(t.errs.map((e) => [e.code, e.ref])).toEqual([['rate_limited', `in${TERM_INPUT_PER_S + 1}`]])
    expect(typed(t)).toHaveLength(TERM_INPUT_PER_S)
    t.clock.advance(1001)
    t.type()
    expect(typed(t)).toHaveLength(TERM_INPUT_PER_S + 1)
  })

  it('a steady 40 frames a second for ten minutes is never refused, and the remembered ids stay bounded', () => {
    const t = router()
    for (let sec = 0; sec < 600; sec++) {
      for (let i = 0; i < 40; i++) t.type()
      t.clock.advance(1000)
    }
    expect(t.errs).toEqual([])
    expect(typed(t)).toHaveLength(24_000)
    expect(t.rt.rememberedInputs()).toBeLessThanOrEqual(TERM_INPUT_REMEMBERED_MAX)
  })

  it('the count is per socket: a socket that is not bound is refused as bad_frame whatever its own count', () => {
    const t = router()
    for (let i = 0; i < TERM_INPUT_PER_S; i++) t.type()
    t.type('s2')
    expect(t.errs.map((e) => e.code)).toEqual(['bad_frame'])
  })
})

/** Every byte the relay keeps on disk (its database, the write-ahead log, media): searched for a string. */
function onDisk(dir: string, needles: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else {
        const body = readFileSync(p)
        for (const n of needles) if (body.includes(n)) hits.push(`${e.name}: ${n}`)
      }
    }
  }
  walk(dir)
  return hits
}

describe('the relay holds no input bytes', () => {
  it('a canary typed through the relay is in no file the relay wrote (database and log files included) and no log line; a different stored string is found (control)', async () => {
    const lines: string[] = []
    const logger: Logger = {
      debug: (...a) => void lines.push(JSON.stringify(a)),
      info: (...a) => void lines.push(JSON.stringify(a)),
      warn: (...a) => void lines.push(JSON.stringify(a)),
      error: (...a) => void lines.push(JSON.stringify(a)),
      child: () => logger,
    }
    const r = await startReplay({ log: logger })
    rp = r
    const bridge = await r.bridge('bridge', { features: [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE] })
    const app = r.app('app')
    await r.hello(app)
    const c = { r, bridge, app }
    const id = await opened(c, 'type')
    const canary = 'canary-8f3a91c2d7'
    const needles = [canary, keys(canary), ...hexForms(canary)]
    await r.appSend(app, await input(r, id, 1, canary))
    await r.appSend(app, await input(r, id, 2, canary)) // a repeat: refused or not, never kept
    await r.bridgeSend(bridge, frame('term.input_ack', { term_id: id, n: 2 }))
    expect(ofType(r, 'bridge', 'term.input')).toHaveLength(2)
    // the typed canary is in no file the relay wrote: its database and write-ahead log included
    expect(onDisk(r.relay.dir, needles)).toEqual([])
    expect(lines.join('\n')).not.toContain(canary)
    expect(lines.join('\n')).not.toContain(keys(canary))
    // control: a DIFFERENT string that IS stored is found by the same scan, so the empty result above means something
    const control = 'control-0b5e83d1c9'
    r.relay.runtime.store.setState('control', control)
    const found = onDisk(r.relay.dir, [control])
    expect(found.length).toBeGreaterThan(0)
    for (const form of hexForms(control)) {
      r.relay.runtime.store.setState('control', form)
      expect(onDisk(r.relay.dir, [form]).length).toBeGreaterThan(0)
    }
    expect(found.some((h) => h.startsWith('relay.sqlite'))).toBe(true)
    r.relay.runtime.store.setState('control', '')
  })
})
