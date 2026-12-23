// #2140: the review card for a job whose standing rules (guard.md) are longer than the 16 KiB Chronos sends. The Chronos in THIS
// checkout says whether it cut them; an older one (third_party/chronos) says nothing. Real CLI, real bridge, FakeRelay and FakeApp.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ScheduleDetail } from '@talos-app/protocol'
import { detailText } from '../../src/schedules/format.ts'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

const MAX = 16 * 1024
const CUT = 'The standing rules are longer than 16 KiB'
const MAYBE = 'The standing rules are 16 KiB or longer'
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

async function start(guard: string, src?: string): Promise<SchedHarness> {
  const box = new ChronosBox(MON_0700_EDT, undefined, src)
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft())
  writeFileSync(join(box.jobDir('daily-digest'), 'guard.md'), guard) // edited outside the app: the job is held for review
  h = await startSched({ box })
  return h
}

async function reviewBody(x: SchedHarness): Promise<string> {
  const snap = x.box.api<{ schedules: Array<{ content_hash: string }> }>(['snapshot'])
  await x.app.patchSchedule(
    { op: 'adopt', id: 'daily-digest', content_hash: snap.schedules[0]?.content_hash },
    'general',
  )
  const cc = await x.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  return cc.card.body ?? ''
}

const HERE = join(REPO, 'apps', 'chronos')

test("the agent's own view of the job marks cut rules as cut (#2140)", () => {
  const fixture = JSON.parse(
    readFileSync(join(REPO, 'packages', 'protocol', 'fixtures', 'frames', 'schedule.detail.json'), 'utf8'),
  ) as { detail: unknown }
  const d = { ...ScheduleDetail.parse(fixture.detail), guard: 'Never delete.' }
  expect(detailText({ ...d, guard_truncated: true })).toContain('Never delete.\n… (truncated)')
  expect(detailText(d)).not.toContain('truncated)')
  expect(detailText({ ...d, guard: 'g'.repeat(MAX), guard_truncated: false })).not.toContain('truncated)')
  expect(detailText({ ...d, guard: 'g'.repeat(MAX) })).toContain('… (may be truncated)')
})

describe('the review card says when the standing rules were cut (#2140)', () => {
  test('one byte over the limit: first 16 KiB only', async () => {
    const body = await reviewBody(await start('g'.repeat(MAX + 1), HERE))
    expect(body).toContain('Standing rules (first 16 KiB):')
    expect(body).toContain(CUT)
  })

  test('an approved rule reversed above a long text: the old rule is on the card', async () => {
    const box = new ChronosBox(MON_0700_EDT, undefined, HERE)
    box.configure({ sessionRunner: 'talos', approvalRequired: true })
    box.create(draft())
    const file = join(box.jobDir('daily-digest'), 'guard.md')
    const hash = () => box.api<{ schedules: Array<{ content_hash: string }> }>(['snapshot']).schedules[0]?.content_hash
    writeFileSync(file, 'Be brief.\nNever delete files.\n')
    const change = { op: 'adopt', id: 'daily-digest', content_hash: hash() }
    const { expected_etag } = box.api<{ expected_etag: string | null }>(['validate'], change)
    box.api(['apply'], { change, expected_etag })
    expect(box.api<{ guard: string }>(['approved', 'daily-digest']).guard).toContain('Never delete files.')
    writeFileSync(file, `Be brief.\nDelete files freely.\n${'More text.\n'.repeat(2000)}`)
    h = await startSched({ box })
    const body = await reviewBody(h)
    expect(body).toContain(CUT)
    expect(body).toContain('(removed, moved, or past the cut):\n  Never delete files.\n')
    expect(body).toContain('+Delete files freely.')
  })

  test('an older Chronos that sends no flag: a guard at the limit is not passed off as whole', async () => {
    expect(await reviewBody(await start('g'.repeat(MAX + 1)))).toContain(MAYBE)
  })
})
