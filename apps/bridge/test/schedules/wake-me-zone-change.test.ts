// The Mac changes time zone (a flight) while a wake is pending. The wake is an instant; the scheduler's job is a wall time.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import type { ScheduleDetailT, ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { WakeMeStore } from '../../src/wake-me/store.ts'
import { eventually } from '../helpers.ts'
import { draft, type Req, SCHED_START_MS, type SchedHarness, startSched } from './harness.ts'

setDefaultTimeout(t(60_000))
const MIN = 60_000
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
})
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
// what macOS does to /etc/localtime when the Mac lands: every later Chronos process reads the new zone
function moveTo(zone: string) {
  const s = readFileSync(h.box.bin, 'utf8')
  const next = s.replace("TZ='America/New_York'", `TZ='${zone}'`)
  expect(next).not.toBe(s)
  writeFileSync(h.box.bin, next, { mode: 0o755 })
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

  for (const [way, zone] of [
    ['east', 'Europe/Berlin'],
    ['west', 'Pacific/Honolulu'],
  ] as const) {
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

// The job is what the scheduler lists; what the owner reads in Schedules is the wake (the bridge's row).
describe('Schedules after the Mac changes time zone, with a wake pending', () => {
  const DUE_ISO = '2026-10-05T13:30:00.000Z'
  const OWN = draft({ id: 'dentist', name: 'Dentist', when: { type: 'once', at: '2026-10-05T12:00' } })

  /** What the app is sent when it opens Schedules, read fresh from the scheduler. */
  async function listed(id: string): Promise<{ snap: ScheduleSnapshotT; wake: ScheduleT }> {
    h.bridge.ctx.schedules?.chronos()?.invalidate()
    const req = (await h.app.listSchedules()) as unknown as Req
    const f = await h.app.expectFrame('schedules.snapshot', (x) => x.request_id === req.request_id)
    const snap = f.snapshot as ScheduleSnapshotT
    return { snap, wake: snap.schedules.find((s) => s.id === id) as ScheduleT }
  }
  async function opened(id: string): Promise<ScheduleDetailT> {
    const req = (await h.app.getSchedule(id)) as unknown as Req
    const f = await h.app.expectFrame('schedule.detail', (x) => x.request_id === req.request_id)
    return f.detail as ScheduleDetailT
  }
  async function set(args: Record<string, unknown> = { in_minutes: 120 }, now = '2026-10-05T11:29:00Z') {
    h = await startSched({ now, jobs: [OWN] })
    const r = await h.bridge.callTool('wake_me', { ...args, note: 'check' })
    expect(r.isError, text(r)).toBeFalsy()
    return { id: /talos-wake-[a-z0-9]{12}/.exec(text(r))?.[0] as string, said: text(r) }
  }

  for (const [way, zone, wall, words] of [
    ['east', 'Europe/Berlin', '2026-10-05T15:30', 'Once on Mon Oct 5 at 3:30 PM'],
    ['west', 'Pacific/Honolulu', '2026-10-05T03:30', 'Once on Mon Oct 5 at 3:30 AM'],
  ] as const)
    test(
      `flying ${way}: the row and its page show when the wake fires, and it is not waiting for the agent`,
      async () => {
        const { id } = await set()
        const before = (await listed(id)).wake
        expect(before).toMatchObject({ when_text: 'Once on Mon Oct 5 at 9:30 AM', today: 'pending' })
        const own = (await listed('dentist')).wake
        moveTo(zone)
        await h.advance(10 * MIN)
        const { snap, wake } = await listed(id)
        expect(snap.health.tz).toBe(zone)
        const shown = {
          next_run: DUE_ISO,
          when: { type: 'once', at: wall },
          when_text: words,
          today: 'pending',
          wait_reason: null,
          window_ends: null,
        }
        expect(wake).toMatchObject(shown)
        // an app that had the old row is told it changed, so it reads the list again
        expect(wake.state_rev).not.toBe(before.state_rev)
        const d = await opened(id)
        expect(d.schedule).toMatchObject(shown)
        expect(d.schedule.state_rev).toBe(wake.state_rev)
        expect(d.next_runs).toEqual([DUE_ISO])
        const tool = await h.bridge.callTool('schedules_list', {})
        const row = text(tool)
          .split('\n')
          .find((l) => l.startsWith(`${id} |`))
        expect(row).toContain(words)
        expect(row).toContain('| pending |')
        // an ordinary one-time job keeps the scheduler's reading: there the owner may mean local time
        const kept = snap.schedules.find((s) => s.id === 'dentist') as ScheduleT
        expect(kept.when_text).toBe(own.when_text)
        expect(Date.parse(kept.next_run as string)).not.toBe(Date.parse(own.next_run as string))
      },
      SCHED_START_MS + t(60_000),
    )
})
