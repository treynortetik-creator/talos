// The notices and status of service-snapshot.ts, run on a bare `this` (a real Sidecar, the rest a stub): each case is one
// finding of the 2026-12-01 review, so a failing one names the rule it broke.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { failKeys } from '../../src/schedules/service-shared.ts'
import { markAll, noticesFor } from '../../src/schedules/service-snapshot.ts'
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

describe('noticesFor: a miss of days ago', () => {
  const OLD = '2026-10-01'
  const oldJob = { ...missedJob, today: 'pending' }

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
