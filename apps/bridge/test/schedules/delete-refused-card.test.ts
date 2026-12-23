// #2220: a delete Chronos refuses because the job's folder cannot be archived says so, and why, on the card. Runs this
// checkout's Chronos (apps/chronos), the one that ships, not the vendored tag the other card tests use.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

type Row = { id: string; etag: string }
const rows = (x: SchedHarness) => x.box.api<{ schedules: Row[] }>(['snapshot']).schedules

/** Approves the delete card for the box's one job after `spoil` made its folder impossible to archive; the card's last text. */
async function refusedDelete(spoil: (box: ChronosBox, dir: string) => void): Promise<string> {
  const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft())
  h = await startSched({ box })
  const dir = box.jobDir('daily-digest')
  spoil(box, dir)
  const etag = rows(h)[0]?.etag
  await h.app.patchSchedule({ op: 'delete', id: 'daily-digest', base_etag: etag }, 'general')
  const { card } = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  await h.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: h.relay.mintStepup(`card:${card.id}`) })
  const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
    direction: 'in',
    timeoutMs: 10_000,
  })
  expect(rows(h).map((r) => r.id)).toContain('daily-digest')
  expect(existsSync(join(dir, 'prompt.md'))).toBe(true)
  return upd.result?.text ?? ''
}

describe('a delete whose folder cannot be archived (#2220)', () => {
  test('a linked job folder with a named pipe: the card names the pipe', async () => {
    const text = await refusedDelete((box, dir) => {
      const real = join(box.home, 'my-job')
      renameSync(dir, real)
      expect(Bun.spawnSync(['mkfifo', join(real, 'feed')]).exitCode).toBe(0)
      symlinkSync(real, dir)
    })
    expect(text).toBe(
      'The job was not deleted: its folder could not be archived: feed: is a named pipe. Nothing was removed. Fix that, then delete the job again.',
    )
  })
})
