// Mac sleep is not run time (#2154): a run open while the Mac slept is not called out of time on wake, and a run that really is stuck
// still ends after its limit of awake time. Real bridges over real Chronos, on an injected clock.
// Sleep is the clock jumping: every timer due by then fires once, late.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { pgidOf } from '../../src/hub/server.ts'
import { nullLogger } from '../../src/log.ts'
import { eventually } from '../helpers.ts'
import {
  ChronosBox,
  draft,
  REPO,
  readSidecar,
  SCHED_START_MS,
  type SchedHarness,
  sleep,
  startSched,
  TZ,
  waitFor,
} from './harness.ts'

const BEFORE_0730 = '2026-10-05T11:29:00Z' // 07:29 EDT, Monday
const NONCE = 'test-nonce-0123456789abcdef'
const GARDEN_NONCE = 'garden-nonce-0123456789abcdef'

let h = undefined as unknown as SchedHarness
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

type Entry = { state: string; error?: unknown }
function writeWorkers(x: SchedHarness, threads: Record<string, Entry>, opts: { stale?: boolean } = {}) {
  const now = x.clock.now()
  // a heartbeat dated ahead stays fresh while the test moves the injected clock (supervisorFresh counts it as skew)
  const at = new Date(opts.stale ? now - 60_000 : now + 30 * 60_000).toISOString()
  const t: Record<string, unknown> = {}
  for (const [id, e] of Object.entries(threads))
    t[id] = {
      state: e.state,
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: e.state === 'live' || e.state === 'busy' ? (pgidOf(process.pid) as number) : 0,
      cwd: x.home,
      error: e.error ?? null,
    }
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: at, workers_supported: true }, threads: t }),
  )
}
function writeNonce(home: string, id: string, nonce: string) {
  mkdirSync(join(home, 'workers', id), { recursive: true })
  writeFileSync(join(home, 'workers', id, 'nonce'), nonce)
}

/** A main bridge with two dedicated threads (trip, garden), a shared one and real Chronos jobs; trip's job runs in trip, garden's in garden. */
async function start(o: { jobs?: Parameters<typeof draft>[0][]; now?: string } = {}) {
  // the scheduler the desktop app ships (apps/chronos); CHRONOS=vendored runs the bridge tests' older copy
  const src = process.env.CHRONOS === 'vendored' ? undefined : join(REPO, 'apps', 'chronos')
  const box = new ChronosBox(o.now ?? BEFORE_0730, TZ, src)
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  for (const j of o.jobs ?? []) box.create(draft(j))
  h = await startSched({
    now: o.now ?? BEFORE_0730,
    box,
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', 'Trip', { session: 'dedicated' }),
        thread('garden', 'Garden', { session: 'dedicated' }),
        thread('shared_one', 'Shared'),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
  const side = h.bridge.ctx.schedules?.sidecar
  // a job whose id starts with trip- / garden- runs in that thread
  for (const j of o.jobs ?? [{ id: 'trip-digest' }, { id: 'garden-water' }]) {
    const id = j?.id ?? ''
    if (id.startsWith('trip-')) expect(side?.setThread(id, 'trip')).toBe(true)
    if (id.startsWith('garden-')) expect(side?.setThread(id, 'garden')).toBe(true)
  }
  return h
}

async function startWorker(id: 'trip' | 'garden', connect = true) {
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: id,
      TALOS_APP_WORKER_NONCE: id === 'trip' ? NONCE : GARDEN_NONCE,
    }),
    logger: nullLogger,
    clock: h.clock, // the same injected time as main: claims are dated by it
  })
  workers.push(w)
  if (connect) expect(await w.startWorker(), JSON.stringify(w.hubClient?.lastRefusal)).toBe(true)
  return w
}

/** Waits until the bridge has offered `n` jobs (they go out one after another). */
const offered = (n: number) =>
  waitFor(
    () => Object.keys((readSidecar(h) as { offers?: object } | undefined)?.offers ?? {}).length >= n,
    15_000,
    `${n} offers`,
  )

const live = (extra: Record<string, Entry> = {}) => ({ trip: { state: 'live' }, garden: { state: 'live' }, ...extra })
const inbound = async (w: Bridge) =>
  JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}') as {
    messages: Array<{ content: string; meta: Record<string, string> }>
    already_handled_by_main: string[]
  }
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''

async function connected() {
  writeWorkers(h, live())
  writeNonce(h.home, 'trip', NONCE)
  writeNonce(h.home, 'garden', GARDEN_NONCE)
  return { trip: await startWorker('trip'), garden: await startWorker('garden') }
}
const MIN = 60_000
const HOUR = 60 * MIN

/** The Mac sleeps: time passes and nothing runs. `wake` false leaves the timers unfired, as when the socket is back before them. */
function macSleeps(ms: number, wake = true) {
  h.box.now = new Date(h.clock.now() + ms).toISOString()
  if (wake) h.clock.jump(ms)
  else h.clock.set(h.clock.now() + ms)
}
const svc = () => h.bridge.ctx.schedules as NonNullable<typeof h.bridge.ctx.schedules>
const statusOf = (runId: string) => svc().sidecar.note(runId)?.status

describe('a run in a thread session', () => {
  test(
    'the Mac sleeps for two hours, one minute into it: the run stays open, is not run twice, and its ok closes it',
    async () => {
      await start({ jobs: [{ id: 'trip-digest', name: 'Trip Digest' }] })
      const { trip } = await connected()
      await h.advance(90_000)
      await offered(1)
      let runId = ''
      await eventually(async () => {
        runId = (await inbound(trip)).messages[0]?.meta.run_id ?? runId
        expect(runId).toMatch(/^r_/)
      })
      expect(text(await trip.callTool('schedule_run_start', { run_id: runId }))).toBe('GO')
      await h.advance(MIN)
      macSleeps(2 * HOUR)
      writeWorkers(h, { trip: { state: 'busy' }, garden: { state: 'live' } })
      for (let i = 0; i < 6; i++) {
        await sleep(t(300))
        h.clock.advance(5_000) // the sockets come back within half a minute of the wake
      }
      await waitFor(() => trip.hubClient?.connected === true && h.bridge.client?.connected === true, 20_000)
      await h.advance(MIN)
      expect(statusOf(runId)).toBe('running')
      expect(h.notesOf('job_failed')).toEqual([])
      expect((await inbound(trip)).messages).toEqual([])
      expect(text(await trip.callTool('schedule_run_done', { run_id: runId, ok: true, summary: 'Posted.' }))).toBe(
        'recorded',
      )
      expect(statusOf(runId)).toBe('ok')
    },
    SCHED_START_MS + t(95_000),
  )
})
