// Close to the plan limit Talos parks every thread session by itself, and each thread's own line comes without a push. The owner gets
// one notice for the whole event: what happened, and when the limit resets if that is known. Real bridge over the FakeRelay,
// workers.json as the supervisor writes it, main's mod state set on the link. No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, loadExampleConfig, t } from '@talos-app/testkit'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

const NOW = '2026-10-28T15:00:00.000Z' // a Wednesday
const H = 3_600_000
const LINE = 'Plan limits are close, so Talos is parking your thread sessions. Main keeps answering.'
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

type Limit = { kind: string; percent: number; resets_at?: string }
const inMs = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString()

async function hub(o: { home?: string; clock?: ReturnType<typeof fakeClock>; timezone?: string } = {}) {
  const clock = o.clock ?? fakeClock(NOW)
  const thread = (id: string) => ({
    ...(loadExampleConfig('default').threads[0] as object),
    id,
    name: id,
    session: 'dedicated',
  })
  const hh = await startHarness({
    clock,
    ...(o.home ? { home: o.home } : {}),
    config: ((c: { threads: { id: string }[] }) => ({
      ...c,
      timezone: o.timezone ?? 'UTC',
      threads: [...c.threads, ...['trip', 'garden', 'books'].map(thread)],
      dedicated: { enabled: true, governor: { on: true } },
    })) as never,
  })
  h = hh
  const limits = (rate_limits: Limit[]) => {
    hh.bridge.ctx.mod.liveState = () => ({
      session_id: 's',
      source: 'mod',
      capabilities: [],
      busy: true, // a running turn: its figures are fresh
      rate_limits,
      surfaces: [],
      at: new Date(clock.now()).toISOString(),
    })
  }
  const workers = (threads: Record<string, string | Record<string, unknown>>) =>
    writeFileSync(
      join(hh.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: {
          pid: 1,
          heartbeat_at: new Date(clock.now()).toISOString(),
          workers_supported: true,
          reads_control: true,
        },
        threads: Object.fromEntries(
          Object.entries(threads).map(([id, e]) => [
            id,
            {
              session_id: null,
              tmux: `t-${id}`,
              pane_pid: 0,
              cwd: hh.home,
              error: null,
              ...(typeof e === 'string' ? { state: e } : e),
            },
          ]),
        ),
      }),
    )
  const control = (id: string) => join(hh.home, 'workers', id, 'control')
  /** Every pushed system line about the parking, in any thread. */
  const told = () =>
    hh.relay.frames.flatMap((r) =>
      r.direction === 'from_bridge' && r.frame.type === 'reply' && r.frame.message.text?.startsWith('Plan limits')
        ? [r.frame]
        : [],
    )
  const tick = async () => {
    hh.bridge.optionCTick()
    await sleep(t(60))
  }
  return { hh, clock, limits, workers, control, told, tick }
}

const five = (percent: number, resets_at?: string): Limit => ({
  kind: 'five_hour',
  percent,
  ...(resets_at ? { resets_at } : {}),
})

describe('Talos parks every thread at the plan limit', () => {
  test(
    'three running threads: each is parked, and one pushed notice says what happened and when the limit resets',
    async () => {
      const x = await hub()
      x.workers({ trip: 'live', garden: 'busy', books: 'live' })
      x.limits([five(96, inMs(3 * H))])
      await x.tick()
      for (const id of ['trip', 'garden', 'books']) expect(existsSync(x.control(id))).toBe(true)
      await waitFor(() => x.told().length > 0, 3000, 'the one notice')
      await x.tick()
      expect(x.told()).toHaveLength(1)
      const f = x.told()[0]
      expect(f?.message).toMatchObject({ author: 'system', thread_id: 'general' })
      expect(f?.message.text).toBe(`${LINE} They can start again once the limit resets at 6 pm.`)
      // not silent and not held back: the relay pushes it
      expect(f?.silent).toBeUndefined()
      expect(f?.push).toBeUndefined()
    },
    t(20_000),
  )

  test(
    'one event is told once: a park written again, a figure that wavers at the mark and a bridge restart add nothing; after the reset it is a new event',
    async () => {
      const x = await hub()
      const reset = inMs(3 * H)
      x.workers({ trip: 'busy' })
      x.limits([five(96, reset)])
      await x.tick()
      await waitFor(() => x.told().length === 1, 3000, 'the one notice')
      // still in its turn after 30 s: the park is written again
      rmSync(x.control('trip'))
      x.clock.set(x.clock.now() + 31_000)
      x.workers({ trip: 'busy' })
      x.limits([five(96, reset)])
      await x.tick()
      expect(existsSync(x.control('trip'))).toBe(true)
      // under the mark and over it again
      x.limits([five(94, reset)])
      await x.tick()
      x.workers({ garden: 'live' })
      x.limits([five(95, reset)])
      await x.tick()
      expect(existsSync(x.control('garden'))).toBe(true)
      expect(x.told()).toHaveLength(1)
      // the bridge starts again on the same home
      const { home } = x.hh
      await x.hh.stop()
      h = undefined
      const y = await hub({ home, clock: x.clock })
      y.workers({ books: 'live' })
      y.limits([five(96, reset)])
      await y.tick()
      expect(existsSync(y.control('books'))).toBe(true)
      expect(y.told()).toHaveLength(0)
      // the limit reset, and the next window fills up too
      y.clock.set(Date.parse(reset) + H)
      y.workers({ trip: 'live' })
      y.limits([five(96, inMs(8 * H))])
      await y.tick()
      await waitFor(() => y.told().length === 1, 3000, 'the next event’s notice')
      expect(y.told()[0]?.message.text).toContain('resets at 11 pm.')
    },
    t(30_000),
  )

  test(
    'nothing Talos parks, nothing to tell: only parked threads, one the supervisor holds for Claude’s own wait, or the lower mark',
    async () => {
      const x = await hub()
      const reset = inMs(3 * H)
      x.workers({ trip: 'parked', garden: 'stopping' })
      x.limits([five(96, reset)])
      await x.tick()
      x.workers({ trip: { state: 'live', limit_wait: { since: NOW, reset } } })
      await x.tick()
      x.workers({ books: 'live' })
      x.limits([five(85, reset)])
      await x.tick()
      expect(x.told()).toHaveLength(0)
      expect(existsSync(x.control('books'))).toBe(false)
    },
    t(20_000),
  )
})
