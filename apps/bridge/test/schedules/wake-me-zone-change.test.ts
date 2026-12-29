// The Mac changes time zone (a flight) while a wake is pending. The wake is an instant; the scheduler's job is a wall time.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import { WakeMeStore } from '../../src/wake-me/store.ts'
import { eventually } from '../helpers.ts'
import { SCHED_START_MS, type SchedHarness, startSched } from './harness.ts'

setDefaultTimeout(t(60_000))
const MIN = 60_000
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
})
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
// what macOS does to /etc/localtime when the Mac lands: every later Chronos process reads the new zone
function moveTo(zone: string) {
  h.chronos.tz = zone
}

const DUE = Date.parse('2026-10-05T13:30:00Z') // the harness is a moment past 11:29, so 120 minutes round up to here

describe('wake_me across a time zone change', () => {
  const store = () => new WakeMeStore(h.bridge.ctx.store.db)
  const jobs = async () => (await h.bridge.ctx.schedules?.adapter.snapshot())?.schedules ?? []
  async function set() {
    h = await startSched({ now: '2026-10-05T11:29:00Z', jobs: [] })
    const r = await h.bridge.callTool('wake_me', { in_minutes: 120, note: 'check' })
    expect(r.isError, text(r)).toBeFalsy()
    const id = /talos-wake-[a-z0-9]{12}/.exec(text(r))?.[0] as string
    expect(store().get(id)?.at).toBe(DUE)
    return id
  }
  /** From just before the due minute: nothing yet, then exactly one wake, and nothing of it left. */
  async function firesOnceAtDue(id: string) {
    await h.advance(DUE - 1000 - h.clock.now())
    expect(h.notesOf('wake')).toHaveLength(0)
    expect(store().get(id)?.state).toBe('pending')
    await h.advance(2000)
    await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
    expect(h.notesOf('wake')[0]?.content).not.toContain('It is late')
    expect(store().get(id)).toBeUndefined()
    expect((await jobs()).map((j) => j.id)).not.toContain(id)
    await h.advance(10 * MIN)
    expect(h.notesOf('wake')).toHaveLength(1)
    expect(h.notesOf('schedule_run')).toHaveLength(0)
  }

  for (const [way, zone] of [['west', 'Pacific/Honolulu']] as const) {
    test(
      `flying ${way}: fires once, at the instant asked for`,
      async () => {
        const id = await set()
        moveTo(zone)
        await h.advance(10 * MIN)
        await firesOnceAtDue(id)
      },
      SCHED_START_MS + t(60_000),
    )
  }
})
