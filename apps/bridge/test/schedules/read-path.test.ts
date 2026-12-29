import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ScheduleSnapshot } from '@talos-app/protocol'
import { draft, longTimeouts, type Req, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

async function snapshotOf(x: SchedHarness) {
  const f = await x.app.listSchedules()
  const s = await x.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
    answerTo: f,
    direction: 'in',
    timeoutMs: 10_000,
  })
  return { frame: f, snapshot: ScheduleSnapshot.parse(s.snapshot) }
}

describe('read path (S3.1)', () => {
  test('an unreadable row is one entry plus an issue, not a dead list', async () => {
    h = await startSched({ real: true, jobs: [draft()] })
    const jobsFile = join(h.box.home, '.config', 'chronos', 'jobs.json')
    const raw = JSON.parse(readFileSync(jobsFile, 'utf8')) as { jobs?: unknown[] } | unknown[]
    const list = (Array.isArray(raw) ? raw : (raw.jobs ?? [])) as Array<Record<string, unknown>>
    list.push({
      id: 'broken-one',
      name: 'Broken',
      time: '99:99',
      days: 'daily',
      catchup_min: 60,
      enabled: true,
      in_session: true,
      headless: false,
    })
    writeFileSync(jobsFile, JSON.stringify(Array.isArray(raw) ? list : { ...raw, jobs: list }))
    await h.advance(2_100) // past the 2 s single-flight window
    const { snapshot } = await snapshotOf(h)
    expect(snapshot.schedules.map((s) => s.id)).toContain('daily-digest')
    expect(snapshot.unreadable.map((u) => u.id)).toContain('broken-one')
    expect(snapshot.health.issues.map((i) => i.code)).toContain('registry_unreadable')
    // a full answer: the app may take a problem it does not name for gone (#2085, canSayGone in the app's logic.ts)
    expect(snapshot.health.headless).not.toBe('unknown')
  })
})
