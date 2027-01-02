// `wake_me` time and note handling (docs/OPTION-C.md "Wake me"): the asked time, rounded up to the minute (never early).
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { noteLimit } from '../src/router/stop-reason-words.ts'
import { withSessionId } from '../src/sdk-thread/runner-util.ts'
import { limitWakeAt } from '../src/wake-me/limit-reset.ts'
import { WakeMe } from '../src/wake-me/service.ts'
import { askedInstant } from '../src/wake-me/time.ts'

const NY = 'America/New_York'
const at = (iso: string) => Date.parse(iso)

test('the asked instant: a local time is read in the scheduler zone; an offset or Z is an instant; rounded up', () => {
  const table = [
    [{ at: '2026-10-05T08:00' }, 0, NY, '2026-10-05T12:00:00Z'],
    [{ at: '2026-10-05T08:00' }, 0, 'Asia/Tokyo', '2026-10-04T23:00:00Z'],
    [{ at: '2026-10-05T08:00-07:00' }, 0, NY, '2026-10-05T15:00:00Z'],
    [{ at: '2026-10-05T15:00:20Z' }, 0, NY, '2026-10-05T15:01:00Z'],
    [{ inMinutes: 1 }, at('2026-10-05T03:59:30Z'), NY, '2026-10-05T04:01:00Z'],
  ] as const
  for (const [asked, now, tz, want] of table) expect(askedInstant(asked, now, tz)).toEqual({ ok: true, ms: at(want) })
})

test("a wake at the plan's limit: a minute after a reset still ahead, within a day, when wanted", () => {
  const now = at('2026-10-05T10:00:00Z')
  const soon = '2026-10-05T12:00:00Z'
  const table: [string, boolean, boolean, number | null][] = [
    [soon, true, false, at('2026-10-05T12:01:00Z')],
    ['2026-10-05T09:59:00Z', true, false, null], // passed
    ['2026-10-06T10:00:01Z', true, false, null], // over 24 hours
    [soon, false, false, null], // setting off
    [soon, true, true, null], // stopped
  ]
  for (const [reset, on, stopped, want] of table) expect(limitWakeAt(reset, now, on, stopped)).toBe(want)
  // a far-off reset is not written down, so no later look finds it; a new conversation drops the one that was
  const rec = { entry: { limit_reset: null as string | null }, pointerTurn: true }
  const hit = (ms: number) => ({ hit: { resetsAt: ms / 1000 }, nowMs: now })
  noteLimit(rec, { api_error_status: 429 }, false, hit(now + 3 * 24 * 3600_000))
  expect(rec.entry.limit_reset).toBeNull() // nothing left for a later tick to pick up
  expect(withSessionId({ limit_reset: soon, previous_ids: [] } as never, 'b').limit_reset).toBeNull()
})

test.each([
  ['switched off', { enabled: false, paused: false }],
  ['paused', { enabled: true, paused: true }],
])('a wake %s is not sent late either, and goes once its job is deleted', async (_what, schedule) => {
  const sent: unknown[] = []
  const db = new Database(':memory:')
  const config = { thread: () => undefined, config: { default_thread: 'main' } }
  const svc = {
    ctx: { store: { db }, config, emit: async (n: unknown) => void sent.push(n) },
    sidecar: { threadOf: () => undefined },
    lastGood: undefined as unknown,
    now: () => at('2026-10-07T12:00:00Z'),
    log: () => {},
    chronos: () => undefined,
    adapter: { detail: async () => ({ detail: { schedule } }) },
  }
  const wake = new WakeMe(svc as never)
  const row = { id: 'wk_1', lane: 'main', thread_id: 'main', at: at('2026-10-05T12:00:00Z'), note: 'n', set_at: 0 }
  wake.store.reserve(row, 10)
  wake.store.move('wk_1', ['creating'], 'pending', 0)
  await wake.sweep()
  expect(sent).toHaveLength(0)
  expect(wake.store.get('wk_1')?.state).toBe('pending')
  svc.lastGood = { schedules: [], unreadable: [], as_of: '2026-10-07T12:00:00Z' }
  await wake.sweep()
  expect(wake.store.get('wk_1')).toBeUndefined()
})
