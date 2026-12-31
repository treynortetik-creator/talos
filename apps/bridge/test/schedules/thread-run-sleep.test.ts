import { expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { awakeAge, noteSleep } from '../../src/schedules/run-sleep.ts'
import type { ScheduleService } from '../../src/schedules/service.ts'
import { Sidecar } from '../../src/schedules/sidecar.ts'
import { testTempDir } from '../temp-dirs.ts'

test('a long sleep ages out old notices but does not count toward the job timeout', () => {
  const clock = fakeClock()
  const sidecar = new Sidecar(testTempDir('run-'), () => true)
  const service = { now: () => clock.now(), sidecar, deps: { instance: 'main' } } as ScheduleService
  const ds = clock.iso().slice(0, 10)
  sidecar.setInflight('run', { id: 'digest', instance: 'main', ds, fire_at: null, claimed_at: clock.now() })
  for (const key of ['old', 'listed']) sidecar.resultQueued(`unsent|${key}`, clock.now())
  noteSleep.call(service)
  for (const gap of [30_000, 10 * 86400_000, 30_000]) {
    clock.advance(gap)
    noteSleep.call(service)
  }
  sidecar.flush(clock.now(), [{ run_id: 'listed' }])
  expect(['old', 'listed'].map((key) => sidecar.wasNotified(`unsent|${key}`))).toEqual([false, true])
  expect(awakeAge.call(service, sidecar.inflightOf('run')!)).toBe(60_000)
})
