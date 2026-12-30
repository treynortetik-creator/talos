// A thread session's scheduled run while MAIN's bridge restarts (#2153): the new bridge takes the run over. Real bridges and Chronos, injected clock.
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

/** The supervisor's word on Trip's session. */
function writeWorkers(x: SchedHarness, state: 'live' | 'busy') {
  // a heartbeat dated ahead stays fresh while the test moves the injected clock (supervisorFresh counts it as skew)
  const at = new Date(x.clock.now() + 3 * 3600_000).toISOString()
  const trip = {
    session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
    tmux: 't-trip',
    pane_pid: pgidOf(process.pid) as number,
    cwd: x.home,
    error: null,
    state,
  }
  writeFile(x, 'workers.json', {
    v: 1,
    supervisor: { pid: 1, heartbeat_at: at, workers_supported: true },
    threads: { trip },
  })
}
const writeFile = (x: SchedHarness, name: string, v: unknown) => writeFileSync(join(x.home, name), JSON.stringify(v))

const config = ((c: Record<string, unknown> & { threads: unknown[] }) => ({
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
    },
  ],
  dedicated: { enabled: true },
})) as never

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
  writeWorkers(h, 'live')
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

/** Main's bridge stops and a new one starts on the same home. */
async function restartMain() {
  const old = h
  await old.stop()
  h = await startSched({
    chronos: old.chronos,
    home: old.home,
    now: new Date(old.clock.now()).toISOString(),
    config,
  })
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
}
const reconnected = (trip: Bridge) =>
  waitFor(() => trip.hubClient?.connected === true, 20_000, 'the thread session to reconnect to the new hub')
const done = (trip: Bridge, runId: string) =>
  trip.callTool('schedule_run_done', { run_id: runId, ok: true, summary: 'Posted.' }).then(text)

describe("Main's bridge restarts while a thread session works on a run", () => {
  test(
    'the session is still up: its ok closes the run ok, and nobody is told it failed',
    async () => {
      const { trip, runId } = await claimed()
      await restartMain()
      writeWorkers(h, 'busy')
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
})
