import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ScheduleDraft } from '../src/index.ts'

const draft = {
  id: 'daily-digest',
  name: 'Daily Digest',
  description: 'Example job',
  when: { type: 'weekdays', time: '07:30' },
  catchup_min: 180,
  enabled: true,
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  model: null,
  notify: 'failure',
  thread_id: 'general',
  prompt: "Summarise yesterday's activity and post it.\n",
}

describe('review fixes: protocol-first snapshot read, per-row Chronos parse, safe names', async () => {
  const { scheduleFromChronos, ChronosJob } = await import('../src/index.ts')
  const threeJobs = () =>
    JSON.parse(
      readFileSync(
        join(__dirname, '..', '..', 'testkit', 'fixtures', 'chronos-0.3', 'snapshot-three-jobs.json'),
        'utf8',
      ),
    )

  it('a job beyond the edit limits is shown read-only, clamped, with controls and bidi marks made safe (F1, F11)', () => {
    const golden = threeJobs()
    const job = ChronosJob.parse({
      ...golden.schedules[0],
      name: `line1\nline2‮${'n'.repeat(300)}`,
      catchup_min: 5000,
      allowed_tools: Array.from({ length: 250 }, (_, i) => `T${i}`),
    })
    const s = scheduleFromChronos(job, { thread_id: null, offerAgeS: null })
    expect(s.editable).toBe(false)
    expect(s.name.length).toBeLessThanOrEqual(200)
    expect(s.name).not.toMatch(/[\n‮]/)
    expect(s.allowed_tools.length).toBe(200)
    expect(s.catchup_min).toBe(5000)
  })
})

describe('a bare Bash in allowed_tools (#1781)', () => {
  it('a draft cannot grant unrestricted Bash', () => {
    const r = ScheduleDraft.safeParse({ ...draft, allowed_tools: ['Read', 'Bash'] })
    expect(r.success).toBe(false)
    const issue = r.error?.issues.find((i) => i.path[0] === 'allowed_tools')
    expect(issue).toBeDefined()
  })
})
