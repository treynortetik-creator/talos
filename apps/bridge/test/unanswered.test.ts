import { describe, expect, test } from 'bun:test'
import { newUlid } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { reportUnansweredFromEarlierRuns, SeenTracker } from '../src/context.ts'
import { nullLogger } from '../src/log.ts'
import type { Notification } from '../src/notify.ts'
import { HARNESS_START_MS, startHarness, waitFor } from './helpers.ts'

test(
  'is reported once after a restart: a line in the thread and a system notification to the agent, and not sent again',
  async () => {
    const clock = fakeClock(new Date().toISOString())
    const h = await startHarness({ clock })
    let second: Bridge | undefined
    try {
      clock.advance(300)
      const notices = () =>
        h.relay.frames.filter((r) => {
          const m = r.raw.message as { author: string; text: string }
          return (
            r.direction === 'from_bridge' &&
            r.raw.type === 'reply' &&
            m.author === 'system' &&
            /may not have been answered/.test(m.text)
          )
        })
      await h.app.sendMessage('general', 'please do the thing')
      await h.waitNotes(1)
      const sentId = h.notes[0]?.meta.message_id
      expect(sentId).toBeTruthy()
      expect(notices()).toHaveLength(0)

      await h.bridge.stop()
      const bridge = await Bridge.create({
        env: h.bridge.ctx.env,
        clock,
        logger: nullLogger,
        inbound: { settleMs: 20, maxSettleMs: 200 },
      })
      second = bridge
      const notes: Notification[] = []
      bridge.setEmit(async (n) => {
        notes.push(n)
      })
      bridge.start()
      await waitFor(() => bridge.client?.connected === true, 10_000, 'the second bridge to connect')

      const roundTrip = async () => {
        const nonce = newUlid()
        h.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
        await h.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
      }
      const settleReplay = async () => {
        await roundTrip()
        clock.advance(300)
        await bridge.inbound?.idle()
        await roundTrip()
      }
      await settleReplay()
      await waitFor(() => notices().length === 1, 5000, 'the unanswered line')
      expect(notices()[0]?.raw.message).toMatchObject({ thread_id: 'general' })
      await waitFor(() => notes.some((n) => n.meta.kind === 'system'), 5000, 'the agent notification')
      const sys = notes.find((n) => n.meta.kind === 'system')
      expect(sys?.content).toMatch(/may not have been answered/)
      expect(sys?.meta.thread_id).toBe('general')
      await settleReplay()
      expect(notes.some((n) => n.meta.message_id === sentId)).toBe(false)
      expect(notices()).toHaveLength(1)
    } finally {
      await second?.stop()
      await h.stop()
    }
  },
  HARNESS_START_MS + t(75_000),
)

describe('SeenTracker persistence', () => {
  const memStore = () => {
    const m = new Map<string, string>()
    return { kvGet: (k: string) => m.get(k), kvSet: (k: string, v: string) => void m.set(k, v) }
  }
  const clock = { now: () => 1_000_000 } as never

  test('entries of this run and of a still-living other process stay; a dead one is reported once', () => {
    const store = memStore()
    const earlier = new SeenTracker({ store, clock })
    earlier.add('general', 'm_a')
    earlier.add('work', 'm_b')
    const me = new SeenTracker({ store, clock })
    me.add('general', 'm_mine')
    // the earlier process is another pid and it is alive: a worker session, or a superseded bridge. Not ours to report.
    const raw = JSON.parse(store.kvGet('unanswered_v1') as string)
    raw.m_a.pid = 424242
    raw.m_b.pid = 424243
    store.kvSet('unanswered_v1', JSON.stringify(raw))
    expect(me.takeUnansweredFromEarlierRuns((pid) => pid === 424242).size).toBe(1) // only m_b's process is dead
    const kept = JSON.parse(store.kvGet('unanswered_v1') as string)
    expect(Object.keys(kept).sort()).toEqual(['m_a', 'm_mine'])
    expect(me.takeUnansweredFromEarlierRuns(() => false).get('general')).toEqual(['m_a'])
    expect(me.takeUnansweredFromEarlierRuns(() => false).size).toBe(0) // at most once
    expect(Object.keys(JSON.parse(store.kvGet('unanswered_v1') as string))).toEqual(['m_mine'])
  })

  test("a message still waiting in Main's inbox is adopted by this run, not reported; its answer then settles it (#1433)", () => {
    const store = memStore()
    const earlier = new SeenTracker({ store, clock })
    earlier.add('general', 'm_queued')
    earlier.add('general', 'm_lost')
    const me = new SeenTracker({ store, clock })
    const out = me.takeUnansweredFromEarlierRuns(
      () => false,
      (id) => id === 'm_queued',
    )
    expect(out.get('general')).toEqual(['m_lost'])
    // the reply this run posts settles the adopted message: no stale entry for the next start to report
    me.answered('general')
    expect(store.kvGet('unanswered_v1')).toBe('{}')
  })

  test('answered after a restart: never reported; one Main is still at waits; a lost one is reported once', async () => {
    const store = memStore()
    const state: Record<string, string> = { m_answered: 'answered', m_open: 'open' }
    for (const id of Object.keys(state)) new SeenTracker({ store, clock }).add('general', id)
    const debt = { get: (id: string) => ({ state: state[id] }) }
    const seen = Object.assign(new SeenTracker({ store, clock }), { debt })
    const told: string[] = [] // this context has nothing to post with, so a report ends in the log
    const log = { warn: (line: string) => told.push(line) }
    const ctx = { mode: 'live', env: { mainSdk: true }, seen, log } as never
    expect([await reportUnansweredFromEarlierRuns(ctx), told.length]).toEqual([true, 0])
    state.m_open = 'abandoned' // Main started over
    for (const _ of [1, 2]) expect([await reportUnansweredFromEarlierRuns(ctx), told.length]).toEqual([false, 1])
  })
})
