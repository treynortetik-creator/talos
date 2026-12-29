import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h: SchedHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

type Rec = Record<string, unknown>

/** Another process writes jobs.json; a key set to undefined is removed. */
function edit(box: ChronosBox, set: Rec) {
  const file = join(box.home, '.config', 'chronos', 'jobs.json')
  const jobs = JSON.parse(readFileSync(file, 'utf8')) as Rec[]
  Object.assign(jobs[0] as Rec, set)
  writeFileSync(file, JSON.stringify(jobs))
}
const row = (box: ChronosBox) =>
  box.api<{ schedules: Array<{ id: string; content_hash: string; changed_outside: boolean }> }>(['snapshot'])
    .schedules[0] as { id: string; content_hash: string; changed_outside: boolean }

/** A job the owner approved with `approved` in its record. */
function approvedBox(approved: Rec): ChronosBox {
  const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ runner: 'headless' }))
  edit(box, approved)
  const s = row(box)
  if (s.changed_outside) box.change({ op: 'adopt', id: s.id, content_hash: s.content_hash })
  expect(row(box).changed_outside).toBe(false)
  return box
}
/** That job after `change` was made outside the app: the card the owner gets. */
async function reviewCard(approved: Rec, change: Rec): Promise<CardT> {
  const box = approvedBox(approved)
  h = await startSched({ box })
  edit(box, change)
  const s = row(box)
  expect(s.changed_outside).toBe(true)
  await h.app.patchSchedule({ op: 'adopt', id: s.id, content_hash: s.content_hash } as never, 'general')
  const { card } = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  return card
}

test('an events-only job that lost its last trigger: the card says nothing starts it by itself', async () => {
  const card = await reviewCard({ clock: false, triggers: [{ type: 'webhook' }] }, { triggers: undefined })
  expect(card.body).toContain('nothing starts it by itself')
})
