// #1616: a run id whose approved text changed before the start is offered again ONCE. A Run now offer is filed under its own run
// id, so the new offer does not replace it: every retry of the old id must be refused, not offer (and with `again` run) the job again.
import { afterEach, expect, test } from 'bun:test'
import { draft, longTimeouts, MON_0700_EDT, nextRun, restartBridge, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
})

const REOFFERED = 'SKIP: its instructions changed since this was offered; a new run was offered with the approved text'
const REPLACED = 'SKIP: this run was replaced by a new one when its instructions changed'

const setPrompt = async (prompt: string) => {
  await h.change({ op: 'update', id: 'daily-digest', base_etag: h.jobs()[0]?.etag as string, set: { prompt } })
}
const runIds = () => h.notesOf('schedule_run').map((x) => x.meta.run_id as string)

/** A Run again tap, then the owner approves new instructions before the agent claims the run. */
async function staleRunNow(opts: Parameters<typeof startSched>[0] = {}) {
  h = await startSched({ now: MON_0700_EDT, jobs: [draft()], ...opts })
  const f = await h.app.runScheduleNow('daily-digest', { again: true })
  await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  const r1 = (await nextRun(h)).meta.run_id as string
  await setPrompt('New text.\n')
  await h.advance(2_100, { catchUp: false })
  return r1
}

test('a replaced id stays refused when the old instructions come back and after a bridge restart', async () => {
  const before = draft().prompt as string
  const r1 = await staleRunNow()
  expect(await h.agent.start(r1)).toBe(REOFFERED)
  const r2 = runIds()[1] as string
  await setPrompt(before) // r1's content hash matches again: it must still not run beside r2
  h = await restartBridge(h)
  expect(await h.agent.start(r1)).toBe(REPLACED)
  expect(r2).not.toBe(r1)
  expect(runIds()).toHaveLength(0) // the restarted harness saw no new offer
})
