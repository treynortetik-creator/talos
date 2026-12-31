// A miss is told whatever the hour (docs/SCHEDULES.md S7.4: "every other miss is reported"). A job whose window closes at or
// after midnight, or while the Mac sleeps past midnight, is read the next day, when Chronos's `today` is already the next run.
import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import type { RunnerDeps } from '../../../src/heartbeat/runner.ts'
import { ChronosBox, draft, longTimeouts, REPO, SCHED_START_MS, type SchedHarness, startSched } from '../harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const missedRows = () =>
  h.bridge.ctx.store.db
    .query<{ body: string }, []>(`SELECT json_extract(json, '$.text') AS body FROM messages WHERE author = 'system'`)
    .all()
    .map((r) => r.body)
    .filter((text) => /(was|were) missed/.test(text ?? ''))

function heartbeatMissed() {
  const runner = h.bridge.ctx.schedules?.heartbeat as unknown as { d: RunnerDeps }
  return runner.d.builtin('some-heartbeat').missed()
}
function expectTold() {
  const why = 'It was set for Mon 10:00 PM. Your Mac may have been asleep.'
  expect(missedRows()).toEqual([expect.stringContaining(why)])
  expect(heartbeatMissed()).toEqual([{ id: 'daily-digest', name: 'Night backup', ds: '2026-10-05', why }])
}
function expectQuiet() {
  expect(missedRows()).toEqual([])
  expect(heartbeatMissed()).toEqual([])
}

type Over = Parameters<typeof draft>[0]
const MON_1900 = '2026-10-05T23:00:00Z'
const TUE_0759 = '2026-10-06T11:59:00Z'
const TUE_0800 = '2026-10-06T12:00:00Z'

/** A box with one job made on Monday 2026-10-05 at 08:00 EDT. */
function boxWith(over: Over) {
  const box = new ChronosBox('2026-10-05T12:00:00Z', undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ name: 'Night backup', ...over }))
  return box
}
async function look() {
  await h.bridge.ctx.schedules?.refresh(true)
  await h.bridge.ctx.schedules?.idle()
}
async function comeUp(box: ChronosBox, up = TUE_0800) {
  h = await startSched({ box, now: up })
  await look()
}
const pause = (box: ChronosBox, now: string, paused: boolean) =>
  box.api(['pause'], { scope: { id: 'daily-digest' }, paused }, now)
const LIMIT = SCHED_START_MS + t(60_000)

const WHENS = [
  ['a daily job', { type: 'daily', time: '22:00' }],
  ['a one-time job', { type: 'once', at: '2026-10-05T22:00' }],
] as const

for (const [name, when] of WHENS)
  test(
    `${name} at 22:00 that the Mac slept through is told the next morning, once`,
    async () => {
      await comeUp(boxWith({ when: when as never }))
      expectTold()
      await h.advance(5 * 60_000)
      await look()
      expectTold()
    },
    LIMIT,
  )

// Read as today's own miss: its window closed this morning.
const OFF_WHENS = [['a job in the small hours', { type: 'daily', time: '04:00' }], WHENS[0]] as const

for (const [name, when] of OFF_WHENS) {
  test(
    `${name}: paused all night and resumed a minute before the bridge looks is not told`,
    async () => {
      const box = boxWith({ when: when as never })
      pause(box, MON_1900, true)
      pause(box, TUE_0759, false)
      await comeUp(box)
      expectQuiet()
    },
    LIMIT,
  )
}
