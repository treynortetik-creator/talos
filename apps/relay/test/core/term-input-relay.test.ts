import { b64urlEncode, TERM_TYPE_FEATURE, TERM_VIEW_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { frame, ofType, onDisk, type Replay, recordingLogger, sent, startReplay, uid } from './hub-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const termId = () => uid('tm_')
const keys = (s: string) => b64urlEncode(new TextEncoder().encode(s))

async function setup() {
  const r = await startReplay()
  rp = r
  const bridge = await r.bridge('bridge', { features: [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE] })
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
    // a Mac that says hello again is sent no term frame at all
    c.bridge.at.onClose()
    await c.r.bridge('bridge2', { features: [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE] })
    expect(sent(c.r, 'bridge2').filter((x) => String(x.type).startsWith('term.'))).toEqual([])
  })
})

describe('the relay holds no input bytes', () => {
  it('a canary typed through the relay is in no file the relay wrote (database and log files included) and no log line; a different stored string is found (control)', async () => {
    const { lines, logger } = recordingLogger()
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

describe('who may type, and an error about it', () => {
  it('a view opened as T1 refuses input: nothing reaches the Mac', async () => {
    const c = await setup()
    const id = await opened(c, 'view')
    const f = await input(c.r, id, 1)
    const at = c.r.log.length
    await c.r.appSend(c.app, f)
    expect(ofType(c.r, 'bridge', 'term.input')).toEqual([])
    expect(errors(c.r, at)).toEqual([['bad_frame', f.id]])
  })
})
