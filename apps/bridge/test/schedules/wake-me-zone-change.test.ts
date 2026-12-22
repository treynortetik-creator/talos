// The Mac changes time zone (a flight) while a wake is pending. The wake is an instant; the scheduler's job is a wall time.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import type { ScheduleDetailT, ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { WakeMeStore } from '../../src/wake-me/store.ts'
import { eventually } from '../helpers.ts'
import { draft, type Req, restartBridge, SCHED_START_MS, type SchedHarness, startSched } from './harness.ts'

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
  test(
    'control: no move, in_minutes 120 fires at 120 minutes',
    async () => {
      h = await startSched({ now: '2026-10-05T11:29:00Z', jobs: [] })
      expect((await h.bridge.callTool('wake_me', { in_minutes: 120, note: 'check' })).isError).toBeFalsy()
      await h.advance(10 * MIN)
      expect(h.notesOf('wake')).toHaveLength(0)
      await h.advance(112 * MIN)
      await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
    },
    SCHED_START_MS + t(60_000),
  )
  test(
    'flying east (New York to Berlin): not fired early',
    async () => {
      h = await startSched({ now: '2026-10-05T11:29:00Z', jobs: [] })
      const r = await h.bridge.callTool('wake_me', { in_minutes: 120, note: 'check' })
      expect(r.isError, text(r)).toBeFalsy()
      moveTo('Europe/Berlin')
      await h.advance(10 * MIN)
      expect(h.notesOf('wake').map((n) => n.content)).toEqual([])
    },
    SCHED_START_MS + t(60_000),
  )
  test(
    'flying west (New York to Honolulu): not hours late',
    async () => {
      h = await startSched({ now: '2026-10-05T11:29:00Z', jobs: [] })
      const r = await h.bridge.callTool('wake_me', { in_minutes: 120, note: 'check' })
      expect(r.isError, text(r)).toBeFalsy()
      moveTo('Pacific/Honolulu')
      await h.advance(150 * MIN) // half an hour past the time
      expect(h.notesOf('wake')).toHaveLength(1)
    },
    SCHED_START_MS + t(60_000),
  )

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

    test(
      `flying ${way} with bridge restarts before and after: still once, at the instant asked for`,
      async () => {
        const id = await set()
        moveTo(zone)
        await h.advance(10 * MIN)
        h = await restartBridge(h)
        expect(h.notesOf('wake')).toHaveLength(0)
        await firesOnceAtDue(id)
        h = await restartBridge(h)
        await h.advance(8 * 60 * MIN) // past the job's wall time in either zone
        expect(h.notesOf('wake')).toHaveLength(0) // the new bridge sends no second one
      },
      SCHED_START_MS * 3 + t(60_000),
    )
  }

  for (const scope of ['the job', 'everything'] as const)
    test(
      `flying west with ${scope} paused by the owner: not sent until it is resumed, then once`,
      async () => {
        const id = await set()
        moveTo('Pacific/Honolulu')
        const pause = (on: boolean) =>
          h.bridge.ctx.schedules?.adapter.setPaused(scope === 'the job' ? { id } : 'all', on)
        await pause(true)
        await h.advance(DUE + 20 * MIN - h.clock.now())
        expect(h.notesOf('wake')).toHaveLength(0)
        expect(store().get(id)?.state).toBe('pending')
        await pause(false)
        await h.advance(2 * MIN)
        await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
        await h.advance(7 * 60 * MIN) // past the job's wall time there
        expect(h.notesOf('wake')).toHaveLength(1)
      },
      SCHED_START_MS + t(60_000),
    )

  test(
    'a send the channel refuses is tried once per tick, not again by the sweep of the same tick',
    async () => {
      const id = await set()
      await h.advance(DUE - 1000 - h.clock.now())
      const emit = h.bridge.ctx.emit
      let tries = 0
      h.bridge.ctx.emit = async (note) => {
        if (note.meta.wake_id !== id) return emit(note)
        tries++
        throw new Error('channel closed')
      }
      const svc = h.bridge.ctx.schedules
      try {
        h.clock.advance(2000)
        await svc?.idle()
        const before = tries
        await svc?.enqueue(() => svc.runnerTick())
        expect(tries - before).toBe(1)
      } finally {
        h.bridge.ctx.emit = emit
      }
      await h.advance(2 * MIN)
      await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    "the owner's Run now still sends a wake before its time, once",
    async () => {
      const id = await set()
      const svc = h.bridge.ctx.schedules
      const r = await svc?.enqueue(() => svc.offer(id, null, null, null, 'run_now', false))
      expect(r?.ok).toBe(true)
      expect(h.notesOf('wake')).toHaveLength(1)
      await h.advance(DUE + 5 * MIN - h.clock.now())
      expect(h.notesOf('wake')).toHaveLength(1)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'set just after landing, while the bridge still has the old zone: the time asked for stands',
    async () => {
      h = await startSched({ now: '2026-10-05T11:29:00Z', jobs: [] })
      moveTo('Pacific/Honolulu')
      const r = await h.bridge.callTool('wake_me', { in_minutes: 120, note: 'check' })
      expect(r.isError, text(r)).toBeFalsy()
      expect(text(r)).toContain('in about 2 h')
      const id = /talos-wake-[a-z0-9]{12}/.exec(text(r))?.[0] as string
      expect(store().get(id)?.at).toBe(DUE)
      await firesOnceAtDue(id)
    },
    SCHED_START_MS + t(60_000),
  )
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

  test(
    'the card that deletes a wake names the time it fires',
    async () => {
      const { id } = await set()
      moveTo('Pacific/Honolulu')
      await h.advance(10 * MIN)
      const { wake } = await listed(id)
      const made = await h.bridge.ctx.schedules?.prepareCard(
        { op: 'delete', id, base_etag: wake.etag },
        {
          proposedBy: 'owner_form',
          threadId: h.bridge.ctx.config.config.default_thread,
          origin: 'chat',
          clientRef: null,
        },
      )
      if (!made?.ok) throw new Error(made?.error ?? 'no schedule service')
      const said = JSON.stringify(made.card)
      expect(said).toContain('Once on Mon Oct 5 at 3:30 AM')
      expect(said).not.toContain('9:30 AM')
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'with no move the row is the scheduler\u2019s own, untouched',
    async () => {
      const { id } = await set()
      const { wake } = await listed(id)
      const raw = (await h.bridge.ctx.schedules?.adapter.snapshot())?.schedules.find((s) => s.id === id)
      expect(wake).toEqual(raw as ScheduleT)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a held wake the owner paused, or switched everything off for, still reads as that',
    async () => {
      const { id } = await set()
      moveTo('Europe/Berlin')
      await h.bridge.ctx.schedules?.adapter.setPaused({ id }, true)
      await h.advance(10 * MIN)
      expect((await listed(id)).wake).toMatchObject({ paused: true, next_run: DUE_ISO, today: 'pending' })
      await h.bridge.ctx.schedules?.adapter.setPaused('all', true)
      expect((await listed(id)).snap.health.paused_all).toBe(true)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a wake that is due and cannot be sent says it is waiting for the agent',
    async () => {
      const { id } = await set()
      moveTo('Europe/Berlin')
      await h.advance(DUE - 1000 - h.clock.now())
      expect((await listed(id)).wake.today).toBe('pending')
      const emit = h.bridge.ctx.emit
      h.bridge.ctx.emit = async (note) => {
        if (note.meta.wake_id !== id) return emit(note)
        throw new Error('channel closed')
      }
      try {
        await h.advance(2000)
        expect((await listed(id)).wake).toMatchObject({ today: 'waiting', next_run: null })
      } finally {
        h.bridge.ctx.emit = emit
      }
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'the second pass of a fall-back hour: the row shows the wake\u2019s time, and the agent is not told another',
    async () => {
      const { id, said } = await set({ at: '2026-11-01T01:10:00-05:00' }, '2026-11-01T05:10:00Z')
      expect(said).toContain('the second time')
      expect(said).not.toContain('Schedules lists it')
      expect((await listed(id)).wake).toMatchObject({
        next_run: '2026-11-01T06:10:00.000Z',
        when: { type: 'once', at: '2026-11-01T01:10' },
        when_text: 'Once on Sun Nov 1 at 1:10 AM',
      })
    },
    SCHED_START_MS + t(60_000),
  )

  test('moving a wake to another state cannot change its time', () => {
    const store = new WakeMeStore(new Database(':memory:'))
    const row = { id: 'talos-wake-000000000000', lane: 'main', thread_id: 'x', at: DUE, note: 'n', set_at: 1 }
    store.reserve(row, 10)
    const move = store.move.bind(store) as (...a: unknown[]) => boolean
    expect(move(row.id, ['creating'], 'pending', 2, DUE + MIN)).toBe(true)
    expect(store.get(row.id)?.at).toBe(DUE)
  })
})
