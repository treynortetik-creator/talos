// One outbox row whose stored frame fails authentication must not stop the resend loop: it is quarantined (kept, skipped,
// logged once) and the rows around it still go out. And the loop re-arms itself even when a pass throws for any reason.
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const START = '2031-06-02T10:00:00.000Z'

type Line = { obj: unknown; msg: string | undefined }
function recordingLog(): Logger & { errors: Line[]; infos: Line[] } {
  const errors: Line[] = []
  const infos: Line[] = []
  const log = {
    errors,
    infos,
    debug() {},
    info(obj: object | string, msg?: string) {
      infos.push({ obj, msg })
    },
    warn() {},
    error(obj: object | string, msg?: string) {
      errors.push({ obj, msg })
    },
    child: () => log,
  }
  return log
}

describe('outbox resend with an unreadable row', () => {
  it('a corrupted row between two good rows: both good rows are resent, the bad one is quarantined and logged once', async () => {
    const c = fakeClock(START)
    const log = recordingLog()
    relay = await startTestRelay({ clock: c, log })
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const first = await a.sendMessage('general', 'first')
    const middle = await a.sendMessage('general', 'middle')
    const last = await a.sendMessage('general', 'last')
    for (const m of [first, middle, last]) await b.reaches('message', m.id, 1)

    // Flip one byte of the middle frame's sealed body: it no longer authenticates.
    const db = relay.runtime.store.db
    const row = db
      .prepare('select e.seq, e.body from core_events e join core_outbox o on o.seq = e.seq where o.frame_id = ?')
      .get(middle.id) as { seq: number; body: Buffer }
    expect(row).toBeDefined()
    const bad = Buffer.from(row.body)
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 0xff
    db.prepare('update core_events set body = ? where seq = ?').run(bad, row.seq)

    await advance(c, 5_000, 1_000)
    await b.reaches('message', first.id, 2)
    await b.reaches('message', last.id, 2)
    await b.sync()
    expect(b.count('message', middle.id)).toBe(1)
    const q = db.prepare('select quarantined_at from core_outbox where frame_id = ?').get(middle.id) as {
      quarantined_at: number | null
    }
    expect(q.quarantined_at).not.toBeNull() // kept, set aside
    const lines = () => log.errors.filter((e) => e.msg === 'outbox frame unreadable; quarantined')
    expect(lines()).toHaveLength(1)
    expect(lines()[0]?.obj).toEqual({ frame: middle.id, err: expect.any(String) })
    expect(JSON.stringify(lines()[0]?.obj)).not.toContain('middle')

    // The loop is alive: the next timed resend still reaches the good rows, and the bad row is not logged again.
    await advance(c, 30_000, 1_000)
    await b.reaches('message', first.id, 3)
    await b.reaches('message', last.id, 3)
    await b.sync()
    expect(b.count('message', middle.id)).toBe(1)
    expect(lines()).toHaveLength(1)

    // A bridge hello (outboxAll) skips it too instead of throwing.
    const b2 = await silentBridge(relay, relay.bridgeKey)
    await b2.reaches('message', first.id, 1)
    await b2.reaches('message', last.id, 1)
    await b2.sync()
    expect(b2.count('message', middle.id)).toBe(0)
  })

  it('a resend pass that throws for another reason still re-arms the loop', async () => {
    const c = fakeClock(START)
    const log = recordingLog()
    relay = await startTestRelay({ clock: c, log })
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'keep trying')
    await b.reaches('message', sent.id, 1)

    const store = relay.runtime.store
    const real = store.outboxDue.bind(store)
    let fail = 1
    const spy = vi.spyOn(store, 'outboxDue').mockImplementation((now: number) => {
      if (fail-- > 0) throw new Error('database is locked')
      return real(now)
    })
    try {
      await advance(c, 5_000, 1_000) // this pass throws
      expect(log.errors.some((e) => e.msg === 'outbox resend pass failed')).toBe(true)
      await advance(c, 2_000, 1_000) // the next pass runs and sends
      await b.reaches('message', sent.id, 2)
    } finally {
      spy.mockRestore()
    }
  })

  it('a pass that keeps failing logs once per error class, and the recovery once', async () => {
    const c = fakeClock(START)
    const log = recordingLog()
    relay = await startTestRelay({ clock: c, log })
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'still here')
    await b.reaches('message', sent.id, 1)

    const store = relay.runtime.store
    const real = store.outboxDue.bind(store)
    let calls = 0
    let fail = 5
    const spy = vi.spyOn(store, 'outboxDue').mockImplementation((now: number) => {
      calls++
      if (fail-- > 0) throw new Error('database is locked')
      return real(now)
    })
    const failed = () => log.errors.filter((e) => e.msg === 'outbox resend pass failed')
    const recovered = () => log.infos.filter((e) => e.msg === 'outbox resend recovered')
    try {
      await advance(c, 6_000, 1_000)
      for (let i = 0; i < 4 && calls < 5; i++) await advance(c, 1_000, 1_000)
      expect(calls).toBeGreaterThanOrEqual(5) // five passes failed
      expect(failed()).toHaveLength(1)
      await advance(c, 2_000, 1_000)
      await b.reaches('message', sent.id, 2)
      expect(recovered()).toHaveLength(1)
      await advance(c, 3_000, 1_000)
      expect(failed()).toHaveLength(1)
      expect(recovered()).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })
})
