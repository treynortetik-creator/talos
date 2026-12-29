import { expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { awakeAge, noteSleep } from '../../src/schedules/run-sleep.ts'
import type { ScheduleService } from '../../src/schedules/service.ts'
import { Sidecar } from '../../src/schedules/sidecar.ts'
import { testTempDir } from '../temp-dirs.ts'

test('a two-hour sleep does not count towards the job timeout, but time awake still does', () => {
  const clock = fakeClock()
  const sidecar = new Sidecar(testTempDir('run-'), () => true)
  const service = { now: () => clock.now(), sidecar, deps: { instance: 'main' } } as ScheduleService
  sidecar.setInflight('run', {
    id: 'digest',
    instance: 'main',
    ds: clock.iso().slice(0, 10),
    fire_at: null,
    claimed_at: clock.now(),
  })
  noteSleep.call(service)
  for (const gap of [30_000, 2 * 3600_000, 30_000]) {
    clock.advance(gap)
    noteSleep.call(service)
  }
  expect(awakeAge.call(service, sidecar.inflightOf('run')!)).toBe(60_000)
})
