// A thread session's scheduled run while MAIN's bridge restarts (#2153, docs/OPTION-C.md "Thread schedules"): the session never
// stopped, so the new bridge takes the run over and its report closes it. A session that is really gone still ends the run as failed.
// Real bridges over real Chronos and the FakeRelay, on an injected clock; workers.json is written the way the supervisor writes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { pgidOf } from '../../src/hub/server.ts'
import { nullLogger } from '../../src/log.ts'
import { eventually } from '../helpers.ts'
import { draft, readSidecar, SCHED_START_MS, type SchedHarness, startSched, waitFor } from './harness.ts'

// real Chronos processes and minutes of injected time; each test starts two bridges or more and says so itself
setDefaultTimeout(t(60_000))
const RESTART = SCHED_START_MS * 2 + t(95_000)

const NONCE = 'test-nonce-0123456789abcdef'
const JOB = 'trip-digest'

let h = undefined as unknown as SchedHarness
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

type Entry = { state: string; started_at?: string }
/** The supervisor's word on Trip's session. `fresh: false`: its heartbeat is old, so nothing in the file proves anything. */
function writeWorkers(x: SchedHarness, e: Entry, fresh = true) {
  const now = x.clock.now()
  // a heartbeat dated ahead stays fresh while the test moves the injected clock (supervisorFresh counts it as skew)
  const at = new Date(fresh ? now + 3 * 3600_000 : now - 60_000).toISOString()
  const up = e.state === 'live' || e.state === 'busy'
  const trip = {
    session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
    tmux: 't-trip',
    pane_pid: up ? (pgidOf(process.pid) as number) : 0,
    cwd: x.home,
    error: null,
    ...e,
  }
  writeFile(x, 'workers.json', {
    v: 1,
    supervisor: { pid: 1, heartbeat_at: at, workers_supported: true },
    threads: e.state === 'missing' ? {} : { trip },
  })
}
const writeFile = (x: SchedHarness, name: string, v: unknown) => writeFileSync(join(x.home, name), JSON.stringify(v))

const configFor = (runtime?: 'sdk') =>
  ((c: Record<string, unknown> & { threads: unknown[] }) => ({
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
        created_at: '2026-10-28T00:00:00.000Z',
        session: 'dedicated',
        ...(runtime ? { runtime } : {}),
      },
    ],
    dedicated: { enabled: true },
  })) as never
const config = configFor()

const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const svc = () => h.bridge.ctx.schedules as NonNullable<typeof h.bridge.ctx.schedules>
const statusOf = (runId: string) => svc().sidecar.note(runId)?.status
const lastRun = async () => (await svc().safeSnapshot()).schedules.find((s) => s.id === JOB)?.last_run
/** What the owner was told about the job (a harness restart also pairs its phone again, which posts lines of its own). */
const jobLines = () =>
  [
    ...new Set(
      h.relay.frames.flatMap((r) =>
        r.direction === 'from_bridge' && r.frame.type === 'reply' && r.frame.message?.author === 'system'
          ? [String(r.frame.message.text ?? '')]
          : [],
      ),
    ),
  ].filter((l) => /trip.digest|scheduled job/i.test(l))

/** Main's bridge with Trip's job started by Trip's own session (schedule_run_start said GO), a minute ago. */
async function claimed() {
  h = await startSched({ now: '2026-10-05T11:29:00Z', jobs: [draft({ id: JOB, name: 'Trip Digest' })], config })
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
  expect(svc().sidecar.setThread(JOB, 'trip')).toBe(true)
  writeWorkers(h, { state: 'live' })
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  const trip = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
    clock: h.clock,
  })
  workers.push(trip)
  expect(await trip.startWorker(), JSON.stringify(trip.hubClient?.lastRefusal)).toBe(true)
  await h.advance(90_000)
  await waitFor(() => Object.keys((readSidecar(h) as { offers?: object } | undefined)?.offers ?? {}).length >= 1)
  let runId = ''
  await eventually(async () => {
    const got = JSON.parse(text(await trip.callTool('read_inbound', {})) || '{}') as {
      messages: Array<{ meta: Record<string, string> }>
    }
    runId = got.messages[0]?.meta.run_id ?? runId
    expect(runId).toMatch(/^r_/)
  })
  expect(text(await trip.callTool('schedule_run_start', { run_id: runId }))).toBe('GO')
  await h.advance(60_000)
  return { trip, runId }
}

/** Main's bridge stops and a new one starts on the same home; `before` runs in between (what the supervisor wrote meanwhile). */
async function restartMain(before: (old: SchedHarness) => void = () => {}, cfg = config) {
  const old = h
  await old.stop()
  before(old)
  h = await startSched({ box: old.box, home: old.home, now: new Date(old.clock.now()).toISOString(), config: cfg })
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
}
const reconnected = (trip: Bridge) =>
  waitFor(() => trip.hubClient?.connected === true, 20_000, 'the thread session to reconnect to the new hub')
const done = (trip: Bridge, runId: string, ok = true) =>
  trip.callTool('schedule_run_done', { run_id: runId, ok, summary: ok ? 'Posted.' : 'The site was down.' }).then(text)

describe("Main's bridge restarts while a thread session works on a run", () => {
  test(
    'the session is still up: its ok closes the run ok, and nobody is told it failed',
    async () => {
      const { trip, runId } = await claimed()
      await restartMain()
      writeWorkers(h, { state: 'busy' })
      await reconnected(trip)
      await h.advance(65_000)
      expect(statusOf(runId)).toBe('running')
      expect(await done(trip, runId)).toBe('recorded')
      await svc().idle()
      expect(statusOf(runId)).toBe('ok')
      expect((await lastRun())?.status).toBe('ok')
      expect(jobLines()).toEqual([])
    },
    RESTART,
  )

  for (const [what, entry] of [
    ['is parked', () => ({ state: 'parked' })],
    ['failed', () => ({ state: 'failed' })],
    [
      'was started again since the claim',
      (x: SchedHarness) => ({ state: 'live', started_at: new Date(x.clock.now()).toISOString() }),
    ],
  ] as Array<[string, (x: SchedHarness) => Entry]>)
    test(
      `the session ${what}: the run ends as failed at once`,
      async () => {
        const { runId } = await claimed()
        await restartMain((old) => writeWorkers(old, entry(old)))
        expect(statusOf(runId)).toBe('session_ended')
        expect(jobLines().join('\n')).toContain('the session restarted mid-run')
      },
      RESTART,
    )
})
