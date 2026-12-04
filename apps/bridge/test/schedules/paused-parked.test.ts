// The Schedules off switch is a pause, and a job nobody expects to run is not "missed" (owner's report: a job switched
// off in the app still read "on" in `chronos list`, and its thread kept getting "was missed"). Real bridge, the owner's
// signed control frames, and the Chronos in THIS checkout (apps/chronos) in a temp HOME: what `chronos list` prints is read
// from the real command. The same silence holds for a run never asked of a thread whose own session is at rest: parked by
// the owner, with the supervisor still running. An idle park (Main down or the Mac asleep looks the same), a crash, a dead
// supervisor or an unstarted offer is told.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { pgidOf } from '../../src/hub/server.ts'
import { ChronosBox, draft, longTimeouts, REPO, SCHED_START_MS, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

const BEFORE_0730 = '2026-10-05T11:29:00Z' // 07:29 EDT, Monday
const JOB = 'daily-digest'

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

/**
 * A bridge on this checkout's Chronos with one session job (07:30, a 30 minute window) posting to the thread "trip", or
 * left on the default thread (`thread: null`). `offers.held` keeps the runner from offering it, as a bridge that was away
 * at the slot never would.
 */
async function start(opts: { thread?: 'trip' | null } = {}) {
  const offers = { held: false }
  const box = new ChronosBox(BEFORE_0730, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ id: JOB, name: 'Daily Digest', catchup_min: 30 }))
  h = await startSched({
    box,
    now: BEFORE_0730,
    wrapAdapter: (a) => {
      const due = a.dueForSession.bind(a)
      a.dueForSession = async () => (offers.held ? [] : due())
      return a
    },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-01T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  if (opts.thread !== null) expect(h.bridge.ctx.schedules?.sidecar.setThread(JOB, 'trip')).toBe(true)
  return offers
}

/** The job's line in the real `chronos list`: its state column ("on", "paused", "disabled") and the whole line. */
function listed() {
  const line = h.box
    .cli(['list'], undefined, new Date(h.clock.now()).toISOString())
    .out.split('\n')
    .find((l) => l.startsWith(`${JOB} `))
  if (!line) throw new Error('chronos list has no job line')
  return { line, state: line.slice(60, 69).trim() }
}

/** The owner's tap, to the answer that settles it: the ack, once the bridge has finished the refresh that follows. */
async function control(action: 'pause' | 'resume' | 'pause_all' | 'resume_all') {
  const f = await h.app.controlSchedule(action, action.endsWith('_all') ? null : JOB)
  await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  await h.bridge.ctx.schedules?.idle()
}

const row = () => h.bridge.ctx.schedules?.lastGood?.schedules.find((s) => s.id === JOB)

/** Past the job's window, with a fresh look at the scheduler: the moment a missed run is reported. */
async function pastTheWindow() {
  await h.advance(40 * 60_000)
  await h.bridge.ctx.schedules?.refresh(true)
  await h.bridge.ctx.schedules?.idle()
}

/** The notice is a system row; `postSystemNotice` has stored and queued it before the refresh above returns. */
const missedRows = () =>
  h.bridge.ctx.store.db
    .query<{ body: string }, []>(`SELECT json_extract(json, '$.text') AS body FROM messages WHERE author = 'system'`)
    .all()
    .map((r) => r.body)
    .filter((text) => text?.includes('was missed'))

/** What the heartbeat's "schedule failures" source would be told was missed today. */
function heartbeatMissed(): string[] {
  const svc = h.bridge.ctx.schedules as unknown as {
    heartbeat: { d: { builtin(self: string): { missed(): Array<{ id: string }> } } }
  }
  return svc.heartbeat.d
    .builtin('some-heartbeat')
    .missed()
    .map((m) => m.id)
}

/** workers.json as a supervisor publishes it, with the same session entry for each thread named. */
function writeSessions(
  state: 'parked' | 'live',
  o: { why?: string; beat?: 'fresh' | 'stale'; supported?: boolean; threads?: string[] } = {},
) {
  // a heartbeat dated ahead stays fresh while the test moves the injected clock
  const beat = new Date(h.clock.now() + (o.beat === 'stale' ? -1 : 3) * 3600_000).toISOString()
  const entry = {
    state,
    session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
    tmux: 't-trip',
    pane_pid: state === 'live' ? (pgidOf(process.pid) as number) : 0,
    cwd: h.home,
    error: null,
    ...(o.why ? { stopped_why: o.why } : {}),
  }
  mkdirSync(h.home, { recursive: true })
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: beat, workers_supported: o.supported ?? true },
      threads: Object.fromEntries((o.threads ?? ['trip']).map((id) => [id, entry])),
    }),
  )
}

/** The clock offers the bridge has recorded for the job. */
const clockOffers = () =>
  (h.bridge.ctx.schedules?.sidecar.offersOfDay(JOB, '2026-10-05') ?? []).filter((o) => o.trigger === 'clock')

/** The window passes with the job never offered, and the thread's session as `session` says. */
async function missedUnasked(session: Parameters<typeof writeSessions>[1] & { thread?: null } = {}) {
  const offers = await start({ thread: session.thread })
  offers.held = true
  writeSessions('parked', { why: 'idle', ...session })
  await pastTheWindow()
  expect(row()?.today).toBe('missed')
  expect(clockOffers()).toEqual([])
}

/** The miss reached the owner: one row in the thread, with this reason, and the heartbeat's list has the job. */
function expectReported(why = 'no session was running in its window') {
  expect(missedRows()).toEqual([`Scheduled job "Daily Digest" was missed: ${why}. Open Schedules.`])
  expect(heartbeatMissed()).toEqual([JOB])
}

describe('the off switch', () => {
  test(
    'what the app switches off, `chronos list` shows as paused; switched on again it shows on',
    async () => {
      await start()
      expect(listed().state).toBe('on')
      await control('pause')
      expect(row()?.paused).toBe(true)
      expect(listed().state).toBe('paused')
      expect(listed().line).toEndWith('next: -') // a paused job has no next run to promise
      await control('resume')
      expect(row()?.paused).toBe(false)
      expect(listed().state).toBe('on')
      await control('pause_all')
      expect(listed().state).toBe('paused')
      await control('resume_all')
      expect(listed().state).toBe('on')
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    'a write Chronos cannot make is an error for the owner, and the job still reads on',
    async () => {
      await start()
      writeFileSync(join(h.box.homeDir(), 'paused-jobs'), 'a file where the folder of pause markers belongs')
      const f = await h.app.controlSchedule('pause', JOB)
      const e = await h.app.expectFrame('error', (x) => x.ref === f.id, { direction: 'in' })
      expect(e.code).toBe('scheduler_unavailable')
      await h.bridge.ctx.schedules?.refresh(true)
      expect(row()?.paused).toBe(false)
      expect(listed().state).toBe('on')
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a switched-off job whose window passes is not reported as missed, not even after it is switched on again',
    async () => {
      await start()
      await control('pause')
      await pastTheWindow()
      expect(missedRows()).toEqual([])
      expect(heartbeatMissed()).toEqual([])
      expect(row()?.paused).toBe(true)
      // the scheduler's own health list says nothing either
      const health = h.box.api<{ issues: Array<{ code: string }> }>(
        ['health'],
        undefined,
        new Date(h.clock.now()).toISOString(),
      )
      expect(health.issues.map((i) => i.code)).not.toContain('missed_recently')
      await control('resume')
      await h.bridge.ctx.schedules?.refresh(true)
      await h.bridge.ctx.schedules?.idle()
      expect(row()?.today).toBe('missed') // Chronos still has no run for the day
      expect(missedRows()).toEqual([])
      expect(heartbeatMissed()).toEqual([])
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    'under Pause all, a passed window is not reported as missed',
    async () => {
      await start()
      await control('pause_all')
      await pastTheWindow()
      expect(missedRows()).toEqual([])
      expect(heartbeatMissed()).toEqual([])
    },
    SCHED_START_MS + t(90_000),
  )
})

describe("a job whose thread's own session is parked", () => {
  for (const why of ['owner'])
    test(
      `parked (${why}) and never asked to run it: nothing is posted, and nothing is saved up for later`,
      async () => {
        await missedUnasked({ why })
        expect(missedRows()).toEqual([])
        expect(heartbeatMissed()).toEqual([])
        writeSessions('live')
        await h.bridge.ctx.schedules?.refresh(true)
        await h.bridge.ctx.schedules?.idle()
        expect(missedRows()).toEqual([])
        expect(heartbeatMissed()).toEqual([])
      },
      SCHED_START_MS + t(90_000),
    )

  for (const why of ['idle', 'crash', 'restart', 'interrupted', undefined])
    test(
      `parked (${why ?? 'no reason recorded'}): the miss is reported`,
      async () => {
        await missedUnasked({ why })
        expectReported()
      },
      SCHED_START_MS + t(90_000),
    )

  test(
    'a parked entry left by a supervisor that stopped beating is not believed: the miss is reported',
    async () => {
      await missedUnasked({ beat: 'stale' })
      expectReported()
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    'a parked entry from a supervisor that runs no thread sessions is not believed: the miss is reported',
    async () => {
      await missedUnasked({ supported: false })
      expectReported()
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    "a job on the default thread is main's: parked entries do not quiet its miss",
    async () => {
      await missedUnasked({ thread: null, threads: ['trip', 'main', 'general'] })
      expectReported()
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    'asked to run it, never started it, then parked: the owner still hears that',
    async () => {
      await start()
      await h.advance(90_000) // offered at 07:30
      expect(clockOffers()).toHaveLength(1)
      writeSessions('parked', { why: 'owner' })
      await pastTheWindow()
      expect(row()?.today).toBe('missed')
      expectReported('the session was asked to run it and never started it')
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    'an offer given back with SKIP is not outstanding: parked by the owner, the miss stays quiet',
    async () => {
      const offers = await start()
      await h.advance(90_000)
      offers.held = true
      const [offer] = clockOffers()
      expect(h.bridge.ctx.schedules?.sidecar.releaseOffer(offer?.run_id as string, 'paused', h.clock.now())).toBe(true)
      writeSessions('parked', { why: 'owner' })
      await pastTheWindow()
      expect(row()?.today).toBe('missed')
      expect(missedRows()).toEqual([])
      expect(heartbeatMissed()).toEqual([])
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    "the parked check reads workers.json through the service's one reader",
    async () => {
      const offers = await start()
      offers.held = true
      writeSessions('parked', { why: 'owner' })
      const reader = h.bridge.ctx.schedules?.workers
      expect(reader).toBeDefined()
      const read = spyOn(reader as NonNullable<typeof reader>, 'read')
      await pastTheWindow()
      expect(heartbeatMissed()).toEqual([])
      expect(read).toHaveBeenCalled()
    },
    SCHED_START_MS + t(90_000),
  )

  test(
    'the same miss with the session running is still reported',
    async () => {
      await start()
      writeSessions('live')
      await h.advance(90_000)
      await pastTheWindow()
      expect(row()?.today).toBe('missed')
      expectReported('the session was asked to run it and never started it')
    },
    SCHED_START_MS + t(90_000),
  )
})
