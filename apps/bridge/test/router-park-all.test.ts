import { afterEach, expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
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
