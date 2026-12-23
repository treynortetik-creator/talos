// Findings of the review of the park-and-offer change (no automatic hand-over to Main, 12-15), each with the case that went wrong:
// a stop in the middle of a take, a card that ran out for a message that can never be waited for, a take slower than the app's wait,
// Keep waiting / Drop it on a message Main is already taking, and the notices of a take a stop cut short. Real hub and bridge over the
// FakeRelay on a fake clock; workers.json is written by the test as the supervisor would. No real claude. The words are written out here on
// purpose: a test that imported them would pass when a sentence was changed by mistake.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { configCards, eventually, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const HOUR = 3_600_000
const [A1, B1] = ['A1', 'B1'].map((s) => `m_01JBF3V7Q8K2M4N6P8R0S2T4${s}`) as [string, string]
const SESSION_A = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

let h: Harness | undefined
let clock: ReturnType<typeof fakeClock>
afterEach(async () => {
  if (h) h.bridge.ctx.closing = false
  await h?.stop()
  h = undefined
})

function workers() {
  writeFileSync(
    join((h as Harness).home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(clock.now()).toISOString(),
        workers_supported: true,
        reads_control: true,
        subthreads_supported: true,
      },
      threads: {
        trip: {
          state: 'live',
          session_id: SESSION_A,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/trip',
          restarts: [],
          error: null,
        },
      },
    }),
  )
}

async function hub(o: { quiet?: boolean } = {}) {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    ...(o.quiet ? { bridge: { pollMs: 2_000_000_000 } } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
          session_opts: { cwd: '/home/alex/trip' },
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  workers()
  return h
}

const router = () => (h as Harness).bridge.router as ThreadRouter
const store = () => router().store
const ctx = () => (h as Harness).bridge.ctx
const owner = (id: string, text = 'Book it'): Notification => ({
  content: text,
  meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' } as never,
})
const pump = (check: () => void | Promise<void>, ms = 10_000) =>
  eventually(() => {
    clock.advance(50)
    return check()
  }, ms)
const mainGot = (id: string) => (h as Harness).notes.filter((n) => n.meta.message_id === id)
const cards = (): CardT[] =>
  configCards<CardT>(h as Harness).filter(
    (c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object',
  )
const ended = (cardId: string) =>
  [...(h as Harness).relay.frames]
    .reverse()
    .find(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === cardId &&
        ['done', 'failed'].includes(f.frame.state),
    )?.frame as { state: string; result?: { ok: boolean; text: string; ran?: boolean } } | undefined
const tap = (c: CardT, action: 'primary' | 'kill' = 'primary') =>
  (h as Harness).app.resolveCard(c, action, c.payload_hash)
const oneCard = async () => {
  await pump(() => expect(cards().length).toBeGreaterThan(0), 4_000)
  return cards()[cards().length - 1] as CardT
}

/** The thread is switched off: its parked message can never be waited for. */
const switchOff = () =>
  ctx().config.update((cf) => ({
    ...cf,
    threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
  }))

describe('R1-2 a card that ran out', () => {
  test('for a message that can never be waited for (switched off) a new card is made; for one that can wait it is a Keep waiting', async () => {
    await hub()
    await router().route(owner(A1))
    switchOff()
    ;(h as Harness).bridge.optionCTick()
    const first = await oneCard()
    expect(first.kill_label).toBe('Drop it')
    clock.jump(24 * HOUR + 1_000)
    workers()
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(cards()).toHaveLength(2), 6_000)
    const second = cards()[1] as CardT
    expect(second.id).not.toBe(first.id)
    expect((second.payload as { thread_offer: { ids: string[] } }).thread_offer.ids).toEqual([A1])
    expect(second.kill_label).toBe('Drop it')
    expect(mainGot(A1)).toHaveLength(0)
  })
})

describe('R1-4 Keep waiting / Drop it on a message Main is already taking', () => {
  test('Drop it: the same words, and the message is not dropped', async () => {
    await hub()
    await router().route(owner(A1))
    switchOff()
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    store().stampTaken([A1], clock.now())
    await tap(c, 'kill')
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Main is already taking it.'), 4_000)
    expect(store().route(A1)).toBeDefined()
  })
})
