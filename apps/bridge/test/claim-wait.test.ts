import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { pgidOf } from '../src/hub/server.ts'
import { advanceSteps, type Harness, pinged, startHarness, waitFor } from './helpers.ts'

const MIN = 60_000
let h: Harness | undefined
let fake: ReturnType<typeof fakeClock> | undefined
let shown = 'live' // the state the test wrote for the thread's session
let extra: Record<string, unknown> = {} // and what else its entry says (pointer_hold, needs_you)
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function writeWorkers(home: string, now: number, state: string) {
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(now).toISOString(),
        workers_supported: true,
        reads_control: true,
      },
      threads: {
        trip: {
          state,
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid) as number,
          cwd: home,
          error: null,
          ...extra,
        },
      },
    }),
  )
}

async function hub(clock: ReturnType<typeof fakeClock>, state: string) {
  extra = {}
  h = await startHarness({
    clock,
    config: (c) => ({
      ...c,
      threads: [
        ...c.threads,
        { ...c.threads[0]!, id: 'trip', name: 'Trip', kind: 'fixed', order: 5, session: 'dedicated' },
      ],
      dedicated: { enabled: true } as never,
    }),
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  shown = state
  fake = clock
  writeWorkers(h.home, clock.now(), state)
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  return h
}

function setEntry(state: string, more: Record<string, unknown> = {}) {
  shown = state
  extra = more
  if (h && fake) writeWorkers(h.home, fake.now(), state)
}

/** Moves the fake clock to `at`: a long jump with set, then short steps (the supervisor's heartbeat kept fresh) so the bridge's timers keep up. */
async function moveTo(clock: ReturnType<typeof fakeClock>, at: number) {
  const left = at - clock.now()
  if (left > 30_000) clock.set(at - 30_000)
  setEntry(shown, extra)
  for (let l = Math.min(left, 30_000); l > 0; l -= 10_000) {
    await advanceSteps(clock, Math.min(10_000, l), 10_000, h?.bridge.client)
    setEntry(shown, extra)
  }
  if (h) await pinged(h)
}

const waitForWake = (hh: Harness, clock: ReturnType<typeof fakeClock>) =>
  waitFor(() => {
    clock.advance(50)
    return existsSync(join(hh.home, 'workers', 'trip', 'wake'))
  }, 4000)

const offerCards = (hh: Harness) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create')
    .map((r) => (r.frame as { card: { id: string; title: string; body?: string; payload?: unknown } }).card)
    .filter((c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object')
    // a durable frame is sent again until it is acknowledged: one card is one id
    .filter((c, i, all) => all.findIndex((o) => o.id === c.id) === i)
const gotOffer = (hh: Harness, clock: ReturnType<typeof fakeClock>) =>
  waitFor(() => {
    clock.advance(50)
    return offerCards(hh).length > 0
  }, 4000)
for (const [state, minutes] of [
  ['busy', 10],
  ['parked', 3],
] as const)
  test(`${state} offers Main once after ${minutes} minutes without handing over the message`, async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, state)
    const deadline = clock.now() + minutes * MIN
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await moveTo(clock, deadline - 1000)
    expect(offerCards(hh)).toEqual([])
    await moveTo(clock, deadline)
    await gotOffer(hh, clock)
    await advanceSteps(clock, 2 * MIN, 30000, hh.bridge.client)
    await pinged(hh)
    expect(hh.notes).toHaveLength(0)
    expect(offerCards(hh)).toHaveLength(1)
  })
const wakePath = (hh: Harness) => join(hh.home, 'workers', 'trip', 'wake')

describe('a session that dies after its pointer was typed and before it read the message', () => {
  /** busy for a minute (seen), then the entry goes to `after` with `more` and the supervisor's wake file is taken (deleted). */
  async function died(after: string, more: Record<string, unknown>) {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, 'busy')
    const t0 = clock.now()
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await moveTo(clock, t0 + 1 * MIN)
    unlinkSync(wakePath(hh)) // the supervisor took the first wake
    setEntry(after, more)
    return { clock, hh, t0 }
  }

  test('the second death is offered to the owner at once (not given to main); no third wake', async () => {
    const { clock, hh, t0 } = await died('parked', { stopped_why: 'crash' })
    await waitForWake(hh, clock)
    unlinkSync(wakePath(hh))
    setEntry('live') // the supervisor resumed it
    await moveTo(clock, t0 + 2 * MIN)
    setEntry('parked', { stopped_why: 'crash' }) // and it died again before reading
    await moveTo(clock, t0 + 4 * MIN)
    await gotOffer(hh, clock)
    expect(hh.notes).toHaveLength(0)
    expect(existsSync(wakePath(hh))).toBe(false)
    await moveTo(clock, t0 + 12 * MIN)
    expect(hh.notes).toHaveLength(0)
    expect(offerCards(hh)).toHaveLength(1) // one card, not one per look
  })

  test('parked by the owner (stopped_why owner): not restarted, and the owner is offered Main at once', async () => {
    const { clock, hh, t0 } = await died('parked', { stopped_why: 'owner' })
    await moveTo(clock, t0 + 2 * MIN)
    await gotOffer(hh, clock)
    expect(hh.notes).toHaveLength(0)
    expect(existsSync(wakePath(hh)), 'a session the owner stopped was woken').toBe(false)
  })
})
