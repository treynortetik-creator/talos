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

describe('a pane thread', () => {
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
