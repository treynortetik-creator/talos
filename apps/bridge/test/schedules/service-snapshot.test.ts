// The notices and status of service-snapshot.ts, run on a bare `this` (a real Sidecar, the rest a stub): each case is one
// finding of the 2026-12-01 review, so a failing one names the rule it broke.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { armDue, newDueState } from '../../src/schedules/due-timer.ts'
import { failKeys, quietMissKey } from '../../src/schedules/service-shared.ts'
import { earlierMiss, markAll, noticesFor, oldMissesText, sendStatus } from '../../src/schedules/service-snapshot.ts'
import { Sidecar } from '../../src/schedules/sidecar.ts'

const NOW = Date.parse('2026-10-05T15:00:00Z')
const newSidecar = () => new Sidecar(mkdtempSync(join(tmpdir(), 'talos-snapshot-')), () => true)
const snapOf = (...schedules: Array<Record<string, unknown>>) =>
  ({ health: { state: 'ok', paused_all: false, issues: [] }, schedules }) as unknown as ScheduleSnapshotT
// biome-ignore lint/suspicious/noExplicitAny: a stub standing in for the service's `this`
type Fake = any
const fakeOf = (sidecar: Sidecar, extra: Record<string, unknown> = {}): Fake => {
  const f: Fake = {
    sidecar,
    now: () => NOW,
    iso: (ms = NOW) => new Date(ms).toISOString(),
    told: [] as Array<{ ds: string; keys: string[] }>,
    markAll: (keys: string[]) => keys.every((k) => sidecar.markNotified(k, NOW)),
    managed: () => false,
    earlierMiss: () => undefined,
    reportFailure: async (_s: unknown, _st: string, ds: string, keys: string[]) => {
      f.markAll(keys)
      f.told.push({ ds, keys })
    },
    ...extra,
  }
  return f
}

test('armDue: a timer just past the next job, one look for all that wait, again only later, and none off a Mac', () => {
  const asks: string[] = []
  const f: Fake = {
    ctx: { mode: 'live', clock: { setTimeout: (_: unknown, ms: number) => asks.push(`in ${ms}`), clearTimeout() {} } },
    now: () => NOW,
    due: newDueState(),
    timers: {},
    chronos: () => ({ onMac: () => f.mac, startLook: async () => asks.push('look') }),
    mac: true,
  }
  const job = (id: string, today: string) =>
    ({ id, today, enabled: true, paused: false, runner: 'headless', next_run: '2026-10-05T15:01:00Z' }) as const
  armDue.call(f, snapOf(job('a', 'pending')))
  for (let i = 0; i < 2; i++) armDue.call(f, snapOf(job('a', 'waiting'), job('b', 'waiting')))
  f.mac = false
  armDue.call(f, snapOf(job('a', 'waiting')))
  expect(asks).toEqual(['in 60250', 'look', 'in 5000', 'in 5000'])
})

describe('noticesFor: failures', () => {
  test('a later failed run on the same day is told even though the first one marked the day key', async () => {
    const sidecar = newSidecar()
    const f = fakeOf(sidecar)
    const job = (run_id: string) => ({ id: 'j', today: 'ok', last_run: { status: 'failed', ds: '2026-10-05', run_id } })
    // the runner told the first failure and marked both of its keys
    f.markAll(failKeys('j', 'r_1', '2026-10-05', 'failed'))
    await noticesFor.call(f, snapOf(job('r_1')))
    expect(f.told).toHaveLength(0)
    await noticesFor.call(f, snapOf(job('r_2')))
    expect(f.told).toHaveLength(1)
  })
})

const missedJob = { id: 'j', name: 'Digest', enabled: true, paused: false, today: 'missed', last_run: null }
const MORNING = '2026-10-05T0900'
const AFTERNOON = '2026-10-05T1400'

describe('noticesFor: misses', () => {
  test('a quiet morning miss does not silence a real miss of a later slot the same day', async () => {
    const sidecar = newSidecar()
    let slot = MORNING
    let quiet = true
    const f = fakeOf(sidecar, {
      missedSlot: () => slot,
      quietMiss: () => quiet,
    })
    await noticesFor.call(f, snapOf(missedJob))
    expect(f.told).toHaveLength(0)
    expect(sidecar.wasNotified(quietMissKey('j', MORNING))).toBe(true)
    // the same quiet miss is not looked at again, even once the job could be told about
    quiet = false
    await noticesFor.call(f, snapOf(missedJob))
    expect(f.told).toHaveLength(0)
    // a later slot that nobody excused is a real miss
    slot = AFTERNOON
    await noticesFor.call(f, snapOf(missedJob))
    expect(f.told).toHaveLength(1)
  })
})

describe('noticesFor: a miss of days ago', () => {
  const OLD = '2026-10-01'
  const oldJob = { ...missedJob, today: 'pending' }

  test('told at once back then: no line now', async () => {
    const sidecar = newSidecar()
    const f = fakeOf(sidecar, { earlierMiss: () => OLD, quietMiss: () => false }) // no `ctx`: a post would throw
    f.markAll(failKeys('j', undefined, OLD, 'missed'))
    await noticesFor.call(f, snapOf(oldJob))
    expect(f.told).toHaveLength(0)
  })

  test('told by another refresh while this one was busy with a newer miss: no second line', async () => {
    const f = fakeOf(newSidecar(), {
      missedSlot: () => MORNING,
      earlierMiss: () => OLD,
      quietMiss: () => false,
      reportFailure: async () => void f.markAll(failKeys('j', undefined, OLD, 'missed')),
    })
    await noticesFor.call(f, snapOf(oldJob, { ...missedJob, id: 'k' }))
    expect(f.sidecar.wasNotified(failKeys('j', undefined, OLD, 'missed')[0] as string)).toBe(true)
  })
})

describe('oldMissesText', () => {
  const old = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Job ${i + 1}`, ds: '2026-10-02' }))
  test('one job, and at most five names however many there are', () => {
    expect(oldMissesText(old(1))).toBe('Scheduled job "Job 1" was missed on Fri, Oct 2. Open Schedules.')
    const many = oldMissesText(old(40))
    expect(many).toStartWith('40 scheduled jobs were missed in the last week: "Job 1" (Fri, Oct 2), ')
    expect(many).toEndWith('"Job 5" (Fri, Oct 2) and 35 more. Open Schedules.')
  })
})

describe('sendStatus: the queued alert', () => {
  const sched = (etag: string) => ({ id: 'j', etag, state_rev: 'r' })
  const statusOf = (etag: string, state = 'ok') =>
    ({ health: { state, paused_all: false, issues: [] }, schedules: [sched(etag)] }) as unknown as ScheduleSnapshotT
  const harness = (gate: () => boolean) => {
    const sent: Array<{ alert: unknown; changed: unknown[]; health: { state: string } }> = []
    const queued: Array<() => Promise<void>> = []
    const f: Fake = {
      now: () => NOW,
      gate,
      statusSig: new Map([['j', 'e0|r']]),
      healthSig: JSON.stringify(['ok', false, []]),
      wasStuck: false,
      lastGood: undefined,
      pendingAlerts: [1, 2, 3].map((n) => ({ kind: 'job_failed', key: `k${n}` })),
      ctx: {
        transport: {
          sendEphemeral: (fr: { alert: unknown; changed: unknown[]; health: { state: string } }) => sent.push(fr),
        },
      },
      enqueue: (fn: () => Promise<void>) => {
        queued.push(fn)
        return Promise.resolve()
      },
      sendStatus: (snap: ScheduleSnapshotT) => sendStatus.call(f, snap),
    }
    return { f, sent, queued }
  }

  test('a queued alert carries the health just sent, not the older last good one', async () => {
    const { f, sent, queued } = harness(() => true)
    f.lastGood = statusOf('e1', 'ok') // the scheduler was fine at the last good read...
    sendStatus.call(f, statusOf('e1', 'degraded')) // ...and is down now: the app was just told so
    expect(sent.at(-1)?.health.state).toBe('degraded')
    await (queued[0] as () => Promise<void>)()
    expect(sent.at(-1)?.health.state).toBe('degraded')
    expect(sent.at(-1)?.alert).toEqual({ kind: 'job_failed', key: 'k2' })
  })
})

describe('markAll: one save for all the keys', () => {
  // The gate closes once the file exists: the first save is the only one the disk takes.
  const oneSave = () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-snapshot-'))
    return new Sidecar(dir, () => !existsSync(join(dir, 'schedules-meta.json')))
  }

  test('a refused save leaves none of the keys, so noticesFor still tells the failure', () => {
    const sidecar = oneSave()
    sidecar.markNotified('seed', NOW) // takes the one save
    const f = fakeOf(sidecar)
    expect(markAll.call(f, ['a', 'b'])).toBe(false)
    expect(sidecar.wasNotified('a')).toBe(false)
    expect(sidecar.wasNotified('b')).toBe(false)
  })
})
