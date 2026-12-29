// gate-reads: apps/bridge/src/term/*
// The Mac's terminal view (src/term/service.ts) against a made-up pane and a fake clock: what goes out, in what order, how
// much, and when it ends. The real tmux is in tmux-real.test.ts. Nothing here waits on the wall clock.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { b64urlDecode, type Frame, TERM_IDLE_S, TERM_RING_BYTES, TERM_WINDOW_BYTES } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { KEY_MIN_GAP_MS, TermService } from '../../src/term/service.ts'
import { fakeOpener } from './fake-source.ts'

const dec = new TextDecoder()
const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
let n = 0
const termId = () => `tm_01HXTEST${String(++n).padStart(15, '0')}`

type Out = Record<string, unknown> & { type: string }
let clock: FakeClock
let sent: Out[]
let db: Database
let audit: TermAudit
let opener: ReturnType<typeof fakeOpener>
let svc: TermService
const revoked = new Set<string>()

const make = (over: Partial<ConstructorParameters<typeof TermService>[0]> = {}, o = fakeOpener()) => {
  opener = o
  return new TermService({
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    send: (f: Frame) => {
      sent.push(f as unknown as Out)
      return true
    },
    openSource: opener.open,
    audit,
    deviceOk: (d: string) => !revoked.has(d),
    sessionOf: (t) => (t === 'main' ? 'agent' : /^[a-z]/.test(t) ? `t-${t}` : null),
    ...over,
  })
}
beforeEach(() => {
  revoked.clear()
  clock = fakeClock()
  sent = []
  db = new Database(':memory:')
  audit = new TermAudit(db)
  svc = make()
})

const of = (type: string, from = 0) => sent.slice(from).filter((f) => f.type === type)
const bytes = (f: Out) => b64urlDecode(f.bytes_b64 as string)
const text = (f: Out) => dec.decode(bytes(f))
/** Opens a view on `main` and lets the keyframe go out. Returns its id and the pane. */
async function opened(target = 'main', device = DEV) {
  const id = termId()
  await svc.open({ term_id: id, target }, device)
  await tick()
  return { id, pane: opener.last() }
}
/** The keyframe's snapshot is a promise: let it settle. */
const tick = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}
const flush = () => clock.advance(16)

describe('output: coalesced, ordered, windowed, and the pane never stalled', () => {
  test('a ring overrun gives the next frame as a fresh keyframe (a skip ahead), and the skipped bytes are never sent', async () => {
    const { id, pane } = await opened()
    clock.advance(KEY_MIN_GAP_MS) // the first picture is old enough for another
    pane.emit('a'.repeat(TERM_WINDOW_BYTES)) // fills the window by bytes: the viewer has not acked any of it
    flush()
    const outsBefore = of('term.out')
    expect(outsBefore.reduce((s, f) => s + bytes(f).length, 0)).toBe(TERM_WINDOW_BYTES)
    const keysBefore = of('term.key').length
    pane.screen = new TextEncoder().encode('SCREEN-AFTER-OVERRUN')
    pane.holdSnapshots()
    pane.emit('b'.repeat(2 * TERM_RING_BYTES)) // far past the ring: what the viewer is owed next has fallen out of it
    flush()
    expect(pane.snapshots).toBe(keysBefore + 1) // a fresh picture is asked for, once, not the bytes
    const at = pane.total
    pane.emit('NEWEST') // arrives while the picture is on its way
    flush()
    pane.hold?.()
    await tick()
    flush()
    const keys = of('term.key')
    expect(keys.length).toBe(keysBefore + 1)
    expect(text(keys[keys.length - 1] as Out)).toBe('SCREEN-AFTER-OVERRUN')
    expect(keys[keys.length - 1]?.at).toBe(at)
    // the stream goes on from the picture's offset: NEWEST, and none of the 512 KiB it skipped
    expect(
      of('term.out')
        .slice(outsBefore.length)
        .map((f) => [f.at, text(f)]),
    ).toEqual([[at, 'NEWEST']])
    // the credit counts from the picture: the viewer's ack of it lets everything after through
    svc.ack(id, at)
    expect(svc.position(id)).toMatchObject({ acked: at })
  })
})

describe('resuming', () => {
  test('from an offset still in the ring: the bytes from there, no keyframe', async () => {
    const { id, pane } = await opened()
    pane.emit('0123456789')
    flush()
    svc.ack(id, 10)
    const keys = of('term.key').length
    const before = sent.length
    svc.resume(id, 4, DEV)
    expect(of('term.key').length).toBe(keys)
    const outs = sent.slice(before).filter((f) => f.type === 'term.out')
    expect(outs.map((f) => [f.at, text(f)])).toEqual([[4, '456789']])
  })
})

describe('time: idle, maximum, and who may close', () => {
  test(`idle ${TERM_IDLE_S}s closes it; any ack moves the time on; the audit says why`, async () => {
    const { id } = await opened()
    clock.advance(TERM_IDLE_S * 1000 - 1)
    expect(svc.viewCount()).toBe(1)
    svc.ack(id, 0) // a heartbeat
    clock.advance(TERM_IDLE_S * 1000 - 1)
    expect(svc.viewCount()).toBe(1)
    clock.advance(1)
    expect(svc.viewCount()).toBe(0)
    expect(of('term.closed').map((f) => f.why)).toEqual(['idle'])
    expect(audit.rows()[0]?.why).toBe('idle')
  })
})

describe('what is kept', () => {
  test('the audit row has tier, device, target, times, why and counts, and never a byte of what the pane showed', async () => {
    const { id, pane } = await opened()
    pane.emit('CANARY-secret-text-123')
    flush()
    svc.close(id, DEV)
    const rows = audit.rows()
    expect(rows.length).toBe(1)
    expect(rows[0]).toMatchObject({ term_id: id, tier: 'view', device_id: DEV, target: 'main', why: 'closed' })
    expect(rows[0]?.closed_at).toBeGreaterThanOrEqual(rows[0]?.opened_at as number)
    expect(rows[0]?.frames_out).toBe(2) // the keyframe and one out
    expect(rows[0]?.bytes_out).toBe('SCREEN'.length + 'CANARY-secret-text-123'.length)
    expect(Object.keys(rows[0] as object).sort()).toEqual(
      [
        'bytes_in',
        'bytes_out',
        'closed_at',
        'device_id',
        'frames_in',
        'frames_out',
        'opened_at',
        'target',
        'term_id',
        'tier',
        'why',
      ].sort(),
    )
    // nothing in the whole database holds the canary
    for (const t of ['term_audit']) {
      const all = JSON.stringify(db.query(`SELECT * FROM ${t}`).all())
      expect(all).not.toContain('CANARY')
    }
  })
})
