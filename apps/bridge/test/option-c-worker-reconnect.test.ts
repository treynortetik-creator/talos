import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid, WakeFile, WORKERS_UNREADABLE_KEY } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

// real bridges and minutes of injected time: what a start and the waits below take on a loaded machine
setDefaultTimeout(t(60_000))

const NONCE = 'test-nonce-0123456789abcdef'
const MIN = 60_000
let h: Harness | undefined
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  if (h) (h.bridge.ctx as { schedules?: unknown }).schedules = undefined // the stand-in of asSessionJob is no service to stop
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
})

async function hub(clock?: ReturnType<typeof fakeClock>): Promise<Harness> {
  h = await startHarness({
    ...(clock ? { clock } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, thread('trip', 'Trip')],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

type Opts = { aside?: boolean; now?: number }
function workersText(home: string, state: string, extra: Record<string, unknown>, o: Opts) {
  const at = new Date(o.now ?? Date.now()).toISOString()
  return `${JSON.stringify({
    v: 1,
    supervisor: { pid: 1, heartbeat_at: at, workers_supported: true, reads_control: true },
    threads: {
      trip: {
        state,
        session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
        tmux: 't-trip',
        pane_pid: pgidOf(process.pid) as number,
        cwd: home,
        ...extra,
      },
    },
    ...(o.aside ? { [WORKERS_UNREADABLE_KEY]: { trip: '{"state":"from_a_newer_mac"}' } } : {}),
  })}\n`
}
function writeWorkers(home: string, state: string, extra: Record<string, unknown> = {}, o: Opts = {}) {
  writeFileSync(join(home, 'workers.json'), workersText(home, state, extra, o))
  mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(home, 'workers', 'trip', 'nonce'), NONCE)
}

/** The cards that offer the owner "Have Main take it" for an owner message nobody could answer (it is no longer given to main on its own). */
const offerCards = (hh: Harness) =>
  hh.relay.frames.filter(
    (r) =>
      r.direction === 'from_bridge' &&
      r.frame.type === 'card.create' &&
      typeof (r.frame.card.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object',
  )
const gotOffer = (hh: Harness) => waitFor(() => offerCards(hh).length > 0, 4000, 'the offer card')

async function connectWorker(hh: Harness): Promise<Bridge> {
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  workers.push(w)
  expect(await w.startWorker(), JSON.stringify(w.hubClient?.lastRefusal)).toBe(true)
  return w
}

const scheduleRun = (id: string) => ({
  content: 'Run the weekly report',
  meta: {
    kind: 'schedule_run',
    trust: 'owner',
    thread_id: 'trip',
    schedule_id: id,
    run_id: `r_${newUlid()}`,
    message_id: `m_${newUlid()}`,
  },
})

/** The schedules service saying the job is a plain session job. */
function asSessionJob(hh: Harness) {
  ;(hh.bridge.ctx as { schedules?: unknown }).schedules = {
    sessionOnly: () => true,
    stop: () => {},
    idle: async () => {},
    childrenEnded: async () => {},
  }
}

const wakePath = (hh: Harness) => join(hh.home, 'workers', 'trip', 'wake')
const readInbound = async (w: Bridge) => JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')

// the hub knows the session is there; the supervisor's word about it is the kind that goes stale
describe('a verified session is connected and workers.json says a stale thing', () => {
  test('a connected session still gets its message after a stale crash report', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live')
    const w = await connectWorker(hh)
    writeWorkers(hh.home, 'stopping', { stopped_why: 'crash' })
    const sent = await hh.app.sendMessage('trip', 'Find a hotel near the station')
    await waitFor(() => existsSync(wakePath(hh)) || hh.notes.length > 0, 4000, 'a route')
    expect(hh.notes.map((n) => n.meta.routed)).toEqual([])
    expect(WakeFile.parse(JSON.parse(readFileSync(wakePath(hh), 'utf8'))).message_ids).toEqual([
      sent.client_msg_id as string,
    ])
    expect((await readInbound(w)).messages.length).toBeGreaterThan(0)
  })
})

describe('a verified session is connected but the supervisor says it is going away or failed', () => {
  test('no session connected: a set-aside entry is still offered to the owner, not given to main', async () => {
    const hh = await hub()
    writeWorkers(hh.home, 'live', {}, { aside: true })
    await hh.app.sendMessage('trip', 'Find a hotel')
    await gotOffer(hh)
    expect(hh.notes).toHaveLength(0)
  })
})

describe('a verified hello', () => {
  test('a schedule nobody claims before the deadline reaches Main', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock)
    writeWorkers(hh.home, 'busy', {}, { now: clock.now() })
    asSessionJob(hh)
    await hh.bridge.router?.route(scheduleRun('s5') as never)
    await pastClaimDeadline(clock, 12 * MIN, () => writeWorkers(hh.home, 'busy', {}, { now: clock.now() }))
    await hh.waitNotes(1)
    expect(hh.notes[0]?.meta.schedule_id).toBe('s5')
  })
})
