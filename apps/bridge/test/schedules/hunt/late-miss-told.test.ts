// A miss is told whatever the hour (docs/SCHEDULES.md S7.4: "every other miss is reported"). A job whose window closes at or
// after midnight, or while the Mac sleeps past midnight, is read the next day, when Chronos's `today` is already the next run.
// Real bridge, and the Chronos in THIS checkout (apps/chronos).
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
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

/** What the heartbeat's "schedule failures" source is told was missed. */
function heartbeatMissed() {
  const svc = h.bridge.ctx.schedules as unknown as {
    heartbeat: { d: { builtin(self: string): { missed(): Array<{ id: string; name: string; ds: string }> } } }
  }
  return svc.heartbeat.d.builtin('some-heartbeat').missed()
}
/** The owner is told once: one row in the thread, and the job with its missed day in the heartbeat's list. */
function expectTold() {
  expect(missedRows()).toEqual(TOLD)
  expect(heartbeatMissed()).toEqual([{ id: 'daily-digest', name: 'Night backup', ds: '2026-10-05' }])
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
/** A bridge that comes up at `up` with nobody having run the job. */
async function comeUp(box: ChronosBox, up = TUE_0800) {
  h = await startSched({ box, now: up })
  await look()
}
const pause = (box: ChronosBox, now: string, paused: boolean, scope: 'all' | { id: string } = { id: 'daily-digest' }) =>
  box.api(['pause'], { scope, paused }, now)
/** The owner approves what is on disk now, as the Adopt card does. */
function approve(box: ChronosBox, now: string) {
  const { schedules } = box.api<{ schedules: Array<{ content_hash: string }> }>(['snapshot'], undefined, now)
  box.change({ op: 'adopt', id: 'daily-digest', content_hash: schedules[0]?.content_hash }, now)
}
const TOLD = ['Scheduled job "Night backup" was missed: no session was running in its window. Open Schedules.']
const LIMIT = SCHED_START_MS + t(60_000)

const WHENS = [
  ['a daily job', { type: 'daily', time: '22:00' }],
  ['a one-time job', { type: 'once', at: '2026-10-05T22:00' }],
  ['a job with several times', { type: 'times', days: 'daily', times: ['12:00', '22:00'] }],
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

// The last one is read as today's own miss: its window closed this morning.
const OFF_WHENS = [...WHENS, ['a job in the small hours', { type: 'daily', time: '04:00' }]] as const

for (const [name, when] of OFF_WHENS) {
  for (const scope of ['all', { id: 'daily-digest' }] as const)
    test(
      `${name}: paused all night (${scope === 'all' ? 'everything' : 'the job'}) and resumed a minute before the bridge looks is not told`,
      async () => {
        const box = boxWith({ when: when as never })
        pause(box, MON_1900, true, scope)
        pause(box, TUE_0759, false, scope)
        await comeUp(box)
        expectQuiet()
      },
      LIMIT,
    )

  test(
    `${name}: held all night and approved in the morning is not told, before or after`,
    async () => {
      const box = boxWith({ when: when as never })
      box.editPromptOutside('daily-digest', 'Edited outside.\n')
      await comeUp(box)
      expectQuiet()
      await h.advance(60_000)
      approve(box, new Date(h.clock.now()).toISOString())
      await h.advance(60_000)
      await look()
      expectQuiet()
    },
    LIMIT,
  )
}

test(
  'a night that ran is not told',
  async () => {
    const box = boxWith({ when: { type: 'daily', time: '22:00' } })
    mkdirSync(box.stateDir(), { recursive: true })
    writeFileSync(join(box.stateDir(), 'ran-daily-digest-2026-10-05'), '')
    await comeUp(box)
    expectQuiet()
  },
  LIMIT,
)

// Friday 08:00 EDT, the Mac off since Monday: that night is past the two days in which a miss gets its own row.
const FRI_0800 = '2026-10-09T12:00:00Z'
const MON_NIGHT = { type: 'days', days: ['mon'], time: '22:00' } as never

test(
  'older misses are told in one line, once, and without an alert',
  async () => {
    const box = boxWith({ when: MON_NIGHT })
    box.create(draft({ id: 'pay-rent', name: 'Rent', when: { type: 'once', at: '2026-10-05T21:00' } as never }))
    await comeUp(box, FRI_0800)
    const line =
      '2 scheduled jobs were missed in the last week: "Night backup" (Mon, Oct 5) and "Rent" (Mon, Oct 5). Open Schedules.'
    expect(missedRows()).toEqual([line])
    expect(heartbeatMissed()).toEqual([])
    await h.advance(5 * 60_000)
    await look()
    expect(missedRows()).toEqual([line])
  },
  LIMIT,
)

test(
  'a job paused when its window closed is not in the line either',
  async () => {
    const box = boxWith({ when: MON_NIGHT })
    pause(box, MON_1900, true)
    pause(box, '2026-10-09T11:59:00Z', false)
    await comeUp(box, FRI_0800)
    expectQuiet()
  },
  LIMIT,
)
