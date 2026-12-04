import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import type { BridgeContext } from '../../src/context.ts'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'
import { ScheduleService } from '../../src/schedules/service.ts'
import { ChronosBox, draft, MON_0700_EDT } from './chronos-box.ts'

test('a deleted job closes its repair only after two distinct consecutive snapshots', async () => {
  const box = new ChronosBox(MON_0700_EDT)
  const db = new Database(':memory:')
  try {
    box.create(draft())
    const jobsFile = join(dirname(box.configFile), 'jobs.json')
    const jobs = readFileSync(jobsFile, 'utf8')
    const clock = fakeClock(box.now)
    const adapter = new ChronosAdapter({
      bin: box.bin,
      timeoutMs: 10_000,
      chronosNow: clock.iso,
      now: clock.now,
      env: { home: box.home },
    })
    const schedules = new ScheduleService(
      { mode: 'live', paths: { home: box.home }, clock, store: { db } } as unknown as BridgeContext,
      { connected: () => true, instance: 'test' },
    )
    schedules.disc = { adapter, state: 'ready' }
    const key = 'repair|daily-digest'
    expect(
      schedules.sidecar.setRepair(key, {
        job: 'daily-digest',
        name: 'Daily Digest',
        day: clock.iso().slice(0, 10),
        ds: '',
        status: 'failed',
        woke_at: clock.now(),
        deadline_at: clock.now() + 3_600_000,
        state: 'waiting',
      }),
    ).toBe(true)
    const state = () => schedules.sidecar.repairOf(key)?.state
    const snapshot = async (present: boolean) => {
      writeFileSync(jobsFile, present ? jobs : '[]')
      adapter.invalidate()
      expect((await schedules.safeSnapshot()).schedules.some((s) => s.id === 'daily-digest')).toBe(present)
    }

    await snapshot(true)
    await snapshot(false)
    await schedules.checkRepairs()
    expect(state()).toBe('waiting')
    await schedules.safeSnapshot() // Chronos can return the same cached read again
    await schedules.checkRepairs()
    expect(state()).toBe('waiting')

    await snapshot(true)
    await snapshot(false)
    await schedules.checkRepairs()
    expect(state()).toBe('waiting')
    await snapshot(false)
    await schedules.checkRepairs()
    expect(state()).toBe('repaired')
  } finally {
    db.close()
    box.dispose()
  }
})
