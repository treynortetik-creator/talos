// The hub's half of the reply debt: the one row with Ask again, and the pane thread's one more pass (router/reply-debt-report.ts).
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { WorkersFileT } from '@talos-app/protocol'
import { ReplyDebt } from '../src/reply-debt.ts'
import { ReplyDebtReport } from '../src/router/reply-debt-report.ts'

const OWNER = { trust: 'owner', kind: 'text' }
const ID = (n: string) => `m_${n.padEnd(26, 'A').slice(0, 26)}`
const NOW = Date.parse('2026-12-17T12:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
let debt: ReplyDebt
let clock = NOW
let offers: Array<{ thread: string; name: string; ids: string[] }>
let plains: string[]
let settled: string[]
let wakes: Array<[string, string[]]>
let offerResult: Promise<boolean> | (() => Promise<boolean>)
let archived = false
let plainFails = false
let unclaimed = false
const flush = () => new Promise<void>((r) => setImmediate(r))
const report = () =>
  new ReplyDebtReport({
    debt,
    thread: (id) => (id === 'boats' ? { name: 'Boat trips', archived } : undefined),
    offer: async (a) => {
      offers.push(a)
      return typeof offerResult === 'function' ? offerResult() : offerResult
    },
    plain: async (_t, text) => {
      plains.push(text)
      if (plainFails) throw new Error('relay down')
    },
    settle: (ids) => void settled.push(...ids),
    unclaimed: () => unclaimed,
    wake: (t, ids) => void wakes.push([t, ids]),
  })
const file = (entry: Record<string, unknown>): WorkersFileT =>
  ({
    v: 1,
    supervisor: { pid: 1, heartbeat_at: iso(clock), workers_supported: true },
    threads: { boats: { state: 'live', last_turn_at: iso(clock + 1000), ...entry } },
  }) as unknown as WorkersFileT

beforeEach(() => {
  clock = NOW
  debt = new ReplyDebt(new Database(':memory:'), () => clock)
  offers = []
  plains = []
  settled = []
  wakes = []
  offerResult = Promise.resolve(true)
  archived = false
  plainFails = false
  unclaimed = false
})

describe('the row', () => {
  test('a due message becomes one Ask again card in its thread, and its claim is settled', async () => {
    debt.arm('main', 'boats', ID('B7K'), 'Is the boat booked?', OWNER)
    debt.arm('main', 'boats', ID('C8M'), 'Hello?', OWNER)
    debt.set([ID('B7K'), ID('C8M')], 'due')
    report().tick(null, NOW)
    await flush()
    expect(offers).toEqual([{ thread: 'boats', name: 'Boat trips', ids: [ID('B7K'), ID('C8M')] }])
    expect(debt.get(ID('B7K'))?.state).toBe('posted')
    expect(settled.sort()).toEqual([ID('B7K'), ID('C8M')])
    report().tick(null, NOW)
    await flush()
    expect(offers).toHaveLength(1) // posted: never twice
  })
  test('a card that cannot be shown gives the plain words, never silence', async () => {
    offerResult = Promise.resolve(false)
    debt.arm('main', 'boats', ID('B7K'), 'Is the boat booked?', OWNER)
    debt.set([ID('B7K')], 'due')
    report().tick(null, NOW)
    await flush()
    expect(plains).toEqual(["Boat trips read your message but didn't answer."])
    expect(debt.get(ID('B7K'))?.state).toBe('posted')
  })
  test('a post that fails stays due and is tried again, up to a cap', async () => {
    offerResult = Promise.resolve(false)
    plainFails = true
    debt.arm('main', 'boats', ID('B7K'), 'x', OWNER)
    debt.set([ID('B7K')], 'due')
    const r = report()
    for (let i = 0; i < 8; i++) {
      r.tick(null, NOW)
      await flush()
      await flush()
    }
    expect(plains).toHaveLength(5) // five tries, then it is left for a restart
    expect(debt.get(ID('B7K'))?.state).toBe('due')
  })
})

describe('a pane thread', () => {
  test('a turn that ended with the message unanswered gets the pointer once, a second end gives the row', () => {
    debt.arm('boats', 'boats', ID('B7K'), 'Is the boat booked?', OWNER)
    clock = NOW + 5000
    const r = report()
    r.tick(file({ last_turn_at: iso(NOW + 1000) }), clock)
    expect(wakes).toEqual([['boats', [ID('B7K')]]])
    expect(debt.get(ID('B7K'))?.state).toBe('nudged')
    r.tick(file({ last_turn_at: iso(NOW + 1000) }), clock) // no new end yet
    expect(wakes).toHaveLength(1)
    expect(debt.get(ID('B7K'))?.state).toBe('nudged')
    clock = NOW + 9000
    r.tick(file({ last_turn_at: iso(NOW + 8000) }), clock)
    expect(debt.get(ID('B7K'))?.state).toBe('due')
    expect(wakes).toHaveLength(1)
  })
  test('a turn in progress, a dialog, a wait on the owner, an SDK thread and a stale supervisor are not an end', () => {
    debt.arm('boats', 'boats', ID('B7K'), 'x', OWNER)
    for (const e of [
      { turn_started_at: iso(clock) },
      { dialog: { kind: 'trust' } },
      { needs_you: { kind: 'dialog' } },
      { runtime: 'sdk' },
      { state: 'busy' },
    ])
      report().tick(file(e), clock)
    report().tick(file({}), clock + 10 * 60_000) // the heartbeat is old
    expect(wakes).toEqual([])
    expect(debt.get(ID('B7K'))?.state).toBe('open')
  })
  const H = 3600_000
  test('a turn the Mac slept through still gets the pointer, and the extra pass its row (#2269)', () => {
    debt.arm('boats', 'boats', ID('B7K'), 'x', OWNER)
    const r = report()
    clock = NOW + 9 * H
    r.tick(file({ turn_started_at: iso(NOW - 1000), last_turn_at: iso(NOW - H) }), clock) // still in the turn that read it
    expect(debt.get(ID('B7K'))?.state).toBe('open')
    r.tick(file({ last_turn_at: iso(clock) }), clock)
    expect(wakes).toEqual([['boats', [ID('B7K')]]])
    const pass = clock + 1000
    clock += 9 * H
    r.tick(file({ turn_started_at: iso(pass), last_turn_at: iso(NOW + 9 * H) }), clock)
    r.tick(file({ last_turn_at: iso(clock) }), clock)
    expect(debt.get(ID('B7K'))?.state).toBe('due')
  })
  // every look at a pane whose session is older than the row: whatever moved since, the row is this session's own turn's
  test.each([0, 2, 3.01, 9, 72])(
    'a second pointer typed into the turn that read the message, after %p h, never writes it off (#2269)',
    (h) => {
      const started = { started_at: iso(NOW - H) }
      for (const before of [
        {},
        { last_turn_at: null },
        { last_turn_at: iso(NOW - H / 2) },
        { parked_at: iso(NOW - 2 * H) },
        { started_at: null },
        { state: 'busy' },
      ]) {
        clock = NOW
        wakes = []
        debt = new ReplyDebt(new Database(':memory:'), () => clock)
        debt.arm('boats', 'boats', ID('B7K'), 'x', OWNER)
        const r = report()
        const entry = { ...started, last_turn_at: null, ...before }
        clock = NOW + h * H + 5000
        r.tick(file({ ...entry, turn_started_at: iso(clock) }), clock) // the second pointer went in: the turn's start moved, its end did not
        expect(debt.get(ID('B7K'))?.state).toBe('open')
        clock += 60_000
        r.tick(file({ ...entry, state: 'live', last_turn_at: iso(clock) }), clock)
        expect([wakes.length, debt.get(ID('B7K'))?.state]).toEqual([1, 'nudged'])
        clock += h * H + 5000 // and the same in the extra pass
        r.tick(file({ ...entry, turn_started_at: iso(clock), last_turn_at: iso(clock - h * H - 5000) }), clock)
        expect(debt.get(ID('B7K'))?.state).toBe('nudged')
        clock += 60_000
        r.tick(file({ ...entry, state: 'live', last_turn_at: iso(clock) }), clock)
        expect(debt.get(ID('B7K'))?.state).toBe('due')
      }
    },
  )
  test('a message answered before the turn ended is not nudged', () => {
    debt.arm('boats', 'boats', ID('B7K'), 'x', OWNER)
    debt.settle('boats')
    report().tick(file({}), clock)
    expect(wakes).toEqual([])
  })
  test('a newer message waiting unclaimed has its own wake coming: no nudge now, the row stays open (R1-10)', () => {
    debt.arm('boats', 'boats', ID('B7K'), 'Is the boat booked?', OWNER)
    unclaimed = true
    const r = report()
    r.tick(file({}), clock + 5000)
    expect(wakes).toEqual([])
    expect(debt.get(ID('B7K'))?.state).toBe('open')
    unclaimed = false // the router's wake was taken; the next look nudges
    r.tick(file({}), clock + 6000)
    expect(wakes).toEqual([['boats', [ID('B7K')]]])
  })
  test('a wake that cannot be written leaves the row open for the next look', () => {
    debt.arm('boats', 'boats', ID('B7K'), 'x', OWNER)
    const r = new ReplyDebtReport({
      debt,
      thread: () => undefined,
      offer: async () => true,
      plain: async () => {},
      settle: () => {},
      unclaimed: () => false,
      wake: () => {
        throw new Error('disk full')
      },
    })
    r.tick(file({}), clock)
    expect(debt.get(ID('B7K'))?.state).toBe('open')
  })
})
