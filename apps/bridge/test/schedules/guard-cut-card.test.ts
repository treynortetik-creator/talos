// #2140: the review card for a job whose standing rules (guard.md) are longer than the 16 KiB Chronos sends. The Chronos in THIS
// checkout says whether it cut them. Real CLI, real bridge, FakeRelay and FakeApp.
import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()
const CUT = 'The standing rules are longer than 16 KiB'
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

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

describe('the review card says when the standing rules were cut (#2140)', () => {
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
    expect(body).toContain('Never delete files.')
    expect(body).toContain('+Delete files freely.')
  })
})
