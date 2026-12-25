// #2395: the review card for a job whose event triggers were changed outside the app names each one, on the Chronos in THIS checkout
// (apps/chronos, the one installs run) in a temp HOME. Nothing is stubbed: the edit lands in jobs.json and the bridge draws the card.
import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Card, type CardT, ScheduleDetail } from '@talos-app/protocol'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h: SchedHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** An approved job, then `edit` written to jobs.json by another process, then the owner opens Review change. */
async function reviewCard(edit: Record<string, unknown>): Promise<CardT> {
  const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ runner: 'headless' }))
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
  expect(Card.safeParse(card).success).toBe(true)
  return card
}
test('each trigger is on the card, one the scheduler refuses too, and nothing of them leaves the Mac outside the card', async () => {
  const card = await reviewCard({
    triggers: [
      { type: 'file', path: '/tmp/drop-box/../TRIG', glob: '*.pdf' },
      { type: 'gmail', query: 'from:billing', body: true },
      { type: 'github', repo: 'octo/hello', event: 'issue' },
      { type: 'webhook' },
      { type: 'ftp', path: '/x' },
    ],
  })
  // the folder the scheduler will watch, not the spelling in the file
  expect(card.body).toContain('- a new or changed file in "/tmp/TRIG" whose name matches "*.pdf"')
  expect(card.body).toContain('- a Gmail message matching "from:billing" (the message body is included)')
  expect(card.body).toContain('- a new issue in "octo/hello" on GitHub')
  expect(card.body).toContain('- a webhook call')
  expect(card.body?.match(/- a trigger that can't be shown here/g)?.length).toBe(1)
  expect(card.destination.find((d) => d.label === 'Runs')?.value).toStartWith(
    'Every day at 7:30 AM. Events start it too: a file',
  )
  const x = await (h as SchedHarness).bridge.ctx.schedules?.adapter.detail('daily-digest', null)
  expect(ScheduleDetail.safeParse(x?.detail).success).toBe(true)
  expect(JSON.stringify(x?.detail)).not.toMatch(/TRIG|billing/)
})
