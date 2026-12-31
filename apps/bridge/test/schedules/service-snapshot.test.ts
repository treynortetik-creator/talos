import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { failKeys } from '../../src/schedules/service-shared.ts'
import { markAll, missedWhy, noticesFor, sendStatus } from '../../src/schedules/service-snapshot.ts'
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
    told: 0,
    markAll: (keys: string[]) => keys.every((k) => sidecar.markNotified(k, NOW)),
    managed: () => false,
    chronos: () => null,
    earlierMiss: () => undefined,
    reportFailure: async (_s: unknown, _st: string, _ds: string, keys: string[]) => {
      f.markAll(keys)
      f.told++
    },
    ...extra,
  }
  return f
}

test('a stuck first read is confirmed once, even across restarts, until recovery', () => {
  const sent: unknown[] = []
  const transport = { sendEphemeral: ({ alert }: Fake) => sent.push(alert?.kind) }
  const f = fakeOf(newSidecar(), { ctx: { transport }, statusSig: null, pendingAlerts: [] })
  const bad = snapOf()
  bad.health.state = 'stuck'
  sendStatus.call(f, bad)
  expect(sent).toHaveLength(0)
  sendStatus.call(f, bad)
  f.statusSig = null
  f.wasStuck = false
  sendStatus.call(f, bad)
  sendStatus.call(f, bad)
  sendStatus.call(f, snapOf())
  sendStatus.call(f, bad)
  expect(sent).toEqual(['scheduler_stuck', undefined, undefined])
  f.now = () => NOW + 86400_000
  sendStatus.call(f, bad)
  f.sidecar.prune(NOW + 10 * 86400_000)
  f.wasStuck = false
  sendStatus.call(f, bad)
  expect(sent.slice(3)).toEqual(['scheduler_stuck'])
})

test('a later failed run on the same day is told even though the first one marked the day key', async () => {
  const f = fakeOf(newSidecar())
  const job = (run_id: string) => ({ id: 'j', today: 'ok', last_run: { status: 'failed', ds: '2026-10-05', run_id } })
  f.markAll(failKeys('j', 'r_1', '2026-10-05', 'failed'))
  await noticesFor.call(f, snapOf(job('r_1')))
  expect(f.told).toBe(0)
  await noticesFor.call(f, snapOf(job('r_2')))
  expect(f.told).toBe(1)
})

const missedJob = { id: 'j', name: 'Digest', enabled: true, paused: false, today: 'missed', last_run: null }
const MORNING = '2026-10-05T0900'

test('a missed reminder names its own time and a possible cause', () => {
  const f = fakeOf(newSidecar())
  const day = '2026-10-05'
  const why = 'It was set for Mon 9:00 AM. Your Mac may have been asleep.'
  expect(missedWhy.call(f, 'j', '2026-10-04', '2026-10-04', { type: 'once', at: `${day}T09:00` })).toBe(why)
  expect(missedWhy.call(f, 'j', day, MORNING, { type: 'times', days: 'daily', times: ['06:00', '09:00'] })).toBe(why)
})

test('an old miss told by another refresh gets no second line', async () => {
  const OLD = '2026-10-01'
  const oldJob = { ...missedJob, today: 'pending' }
  const f = fakeOf(newSidecar(), {
    missedSlot: () => MORNING,
    earlierMiss: (id: string) => (id === 'j' ? OLD : undefined),
    quietMiss: () => false,
    reportFailure: async () => void f.markAll(failKeys('j', undefined, OLD, 'missed')),
  })
  await noticesFor.call(f, snapOf(oldJob, { ...missedJob, id: 'k' }))
  expect(f.sidecar.wasNotified(failKeys('j', undefined, OLD, 'missed')[0] as string)).toBe(true)
})

test('a refused save leaves none of the keys, so noticesFor still tells the failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'talos-snapshot-'))
  const sidecar = new Sidecar(dir, () => !existsSync(join(dir, 'schedules-meta.json')))
  sidecar.markNotified('seed', NOW) // takes the one save
  expect(markAll.call(fakeOf(sidecar), ['a', 'b'])).toBe(false)
  expect(sidecar.wasNotified('a')).toBe(false)
  expect(sidecar.wasNotified('b')).toBe(false)
})
