// A thread the owner named "Main" has the id `main`. Its own session and the main session keep apart: their `wake_me` timers, and who
// proposed a schedule card. Real bridges (main = the hub, thread sessions in worker mode) over real Chronos and the FakeRelay, on an
// injected clock.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { pgidOf } from '../../src/hub/server.ts'
import { nullLogger } from '../../src/log.ts'
import { WakeMeStore } from '../../src/wake-me/store.ts'
import { eventually } from '../helpers.ts'
import { SCHED_START_MS, type SchedHarness, startSched, waitFor } from './harness.ts'

// real Chronos processes and minutes of injected time: what longTimeouts() sets (60 s), written out so timing-lint can see it
setDefaultTimeout(t(60_000))

const MON_0729_EDT = '2026-10-05T11:29:00Z'
const NONCE = 'test-nonce-0123456789abcdef'
const MAIN_NONCE = 'thread-main-nonce-0123456789abcdef'
const MIN = 60_000

let h = undefined as unknown as SchedHarness
const workers: Bridge[] = []
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop()
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

/** The card a `schedule_propose` answer names, or the whole answer when it names none. */
const cardId = (r: { content: Array<{ text?: string }> }) => /card (\S+) pending/.exec(text(r))?.[1] ?? text(r)
const daily = (name: string) => ({
  op: 'create',
  name,
  prompt: 'Check the plants.',
  when: { type: 'daily', time: '09:00' },
  thread_id: 'main',
  reason: 'a daily check',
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

type Entry = { state: string }
function writeWorkers(x: SchedHarness, threads: Record<string, Entry>) {
  const now = x.clock.now()
  // dated ahead so it stays fresh while the test moves the injected clock (supervisorFresh counts it as skew)
  const at = new Date(now + 3 * 24 * 3600_000).toISOString()
  const t: Record<string, unknown> = {}
  for (const [id, e] of Object.entries(threads))
    t[id] = {
      state: e.state,
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: e.state === 'live' || e.state === 'busy' ? (pgidOf(process.pid) as number) : 0,
      cwd: x.home,
      error: null,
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

async function start(now = MON_0729_EDT) {
  h = await startSched({
    now,
    jobs: [],
    config: schedConfig,
  })
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
  return h
}

const schedConfig = ((c: Record<string, unknown> & { threads: unknown[] }) => ({
  ...c,
  threads: [
    ...c.threads,
    thread('trip', 'Trip', { session: 'dedicated' }),
    thread('main', 'Main', { session: 'dedicated' }),
  ],
  dedicated: { enabled: true },
})) as never

async function startWorker(id: 'trip' | 'main') {
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: id,
      TALOS_APP_WORKER_NONCE: id === 'trip' ? NONCE : MAIN_NONCE,
    }),
    logger: nullLogger,
    clock: h.clock,
  })
  workers.push(w)
  expect(await w.startWorker(), JSON.stringify(w.hubClient?.lastRefusal)).toBe(true)
  return w
}

async function connected() {
  writeWorkers(h, { trip: { state: 'live' }, main: { state: 'live' } })
  writeNonce(h.home, 'trip', NONCE)
  writeNonce(h.home, 'main', MAIN_NONCE)
  return { trip: await startWorker('trip'), main: await startWorker('main') }
}

const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const idIn = (s: string) => /talos-wake-[a-z0-9]{12}/.exec(s)?.[0] as string
const store = () => new WakeMeStore(h.bridge.ctx.store.db)
const inbound = async (w: Bridge) =>
  JSON.parse(text(await w.callTool('read_inbound', {})) || '{}') as {
    messages: Array<{ content: string; meta: Record<string, string> }>
  }

describe('a thread whose id is `main`', () => {
  test(
    "it cannot see the main session's wake",
    async () => {
      await start()
      const { main } = await connected()
      await h.bridge.callTool('wake_me', { in_minutes: 30, note: 'private main plan' })
      expect(text(await main.callTool('schedules_list', {}))).not.toContain('private main plan')
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    "it cannot cancel the main session's wake",
    async () => {
      await start()
      const { main } = await connected()
      const id = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 30, note: 'private main plan' })))
      const r = await main.callTool('wake_me', { cancel: id })
      expect(store().get(id)?.state, text(r)).toBe('pending')
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'its own wake comes back to it, not to the main session',
    async () => {
      await start()
      const { main } = await connected()
      const r = await main.callTool('wake_me', { in_minutes: 5, note: 'finish the thread job' })
      expect(r.isError, text(r)).toBeFalsy()
      await h.advance(7 * MIN)
      await eventually(() => expect(store().allOpen()).toHaveLength(0))
      const toMain = h.notesOf('wake').map((n) => n.content.split('\n')[0])
      const toThread = (await inbound(main)).messages.map((m) => m.content.split('\n')[0])
      expect({ toMain, toThread }).toEqual({ toMain: [], toThread: ['You asked to be woken: finish the thread job'] })
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a schedule card it proposes is recorded as its own, and one of the main session is not',
    async () => {
      await start()
      const { main } = await connected()
      const own = cardId(await main.callTool('schedule_propose', daily('Plants')))
      const mains = cardId(await h.bridge.callTool('schedule_propose', daily('Garden')))
      expect(h.bridge.ctx.schedules?.cardProposer(own)).toBe('main')
      expect(h.bridge.ctx.schedules?.cardProposer(mains)).toBeNull()
    },
    SCHED_START_MS + t(60_000),
  )
})
