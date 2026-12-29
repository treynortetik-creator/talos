import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, WIDENED_WARNING } from '@talos-app/protocol'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h: SchedHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** An approved job, then `edit` written to jobs.json by another process, then the owner opens Review change. */
async function reviewCard(edit: Record<string, unknown>, initial: Record<string, unknown> = {}): Promise<CardT> {
  const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ runner: 'headless', ...initial }))
  h = await startSched({ box })
  const file = join(box.home, '.config', 'chronos', 'jobs.json')
  const jobs = JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>>
  Object.assign(jobs[0] as object, edit)
  writeFileSync(file, JSON.stringify(jobs))
  const s = box.api<{ schedules: Array<{ id: string; content_hash: string; changed_outside: boolean }> }>(['snapshot'])
    .schedules[0]
  expect(s?.changed_outside).toBe(true)
  await h.app.patchSchedule({ op: 'adopt', id: s?.id, content_hash: s?.content_hash } as never, 'general')
  const { card } = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  return card
}
test('trigger details are shown for approval but hidden in schedule details', async () => {
  const card = await reviewCard({
    triggers: [
      { type: 'file', path: '/tmp/drop-box/../TRIG', glob: '*.pdf' },
      { type: 'gmail', query: 'from:billing', body: true },
    ],
  })
  expect(card.body).toContain('/tmp/TRIG')
  expect(card.body).toContain('from:billing')
  const x = await (h as SchedHarness).bridge.ctx.schedules?.adapter.detail('daily-digest', null)
  expect(x?.detail).toBeDefined()
  expect(JSON.stringify(x?.detail)).not.toMatch(/TRIG|billing/)
})

test('a job edited to add write access requires a high-risk warning', async () => {
  const read = 'Read(/nohome/alex/notes/**)'
  const edit = 'Edit(/nohome/alex/notes/**)'
  const card = await reviewCard({ allowed_tools: [read, edit] }, { permissions: 'restricted', allowed_tools: [read] })
  expect(card.body).toContain(edit)
  expect(card.risk).toBe('high')
  expect(card.warning).toBe(WIDENED_WARNING)
})
