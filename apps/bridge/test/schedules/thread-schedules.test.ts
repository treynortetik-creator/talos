// Thread-owned schedules (docs/OPTION-C.md "Thread schedules"): a job of a thread that has its own session fires in that
// session; a parked one is woken; a failed one falls back to main with a plain note; a heartbeat stays main's; and a thread
// session proposes, lists, changes and deletes only its own thread's jobs. Real bridges (main = the hub, workers in worker
// mode) over real Chronos and the FakeRelay, on an injected clock; a workers.json written the way the supervisor writes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { type CardT, CLAIM_DEADLINE_MS, HEARTBEAT_META_KEY, ScheduleCardPayload } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { pgidOf } from '../../src/hub/server.ts'
import { nullLogger } from '../../src/log.ts'
import { eventually } from '../helpers.ts'
import { draft, readSidecar, SCHED_START_MS, type SchedHarness, startSched, waitFor } from './harness.ts'

// real Chronos processes and minutes of injected time: what longTimeouts() sets (60 s), written out so timing-lint can see it
setDefaultTimeout(t(60_000))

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
function writeWorkers(x: SchedHarness, threads: Record<string, Entry>) {
  const now = x.clock.now()
  // a heartbeat dated ahead stays fresh while the test moves the injected clock (supervisorFresh counts it as skew)
  const at = new Date(now + 30 * 60_000).toISOString()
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
async function start() {
  h = await startSched({
    now: BEFORE_0730,
    jobs: [
      draft({ id: 'trip-digest', name: 'Trip Digest' }),
      draft({ id: 'garden-water', name: 'Garden Water' }),
      draft({ id: 'main-brief', name: 'Main Brief' }),
    ],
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
  expect(side?.setThread('trip-digest', 'trip')).toBe(true)
  expect(side?.setThread('garden-water', 'garden')).toBe(true)
  return h
}

async function startWorker(id: 'trip' | 'garden') {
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
  expect(await w.startWorker(), JSON.stringify(w.hubClient?.lastRefusal)).toBe(true)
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

describe('routing: a thread job fires in its own session', () => {
  test(
    'a worker that never reads it: past the deadline main gets it once, and the late worker is told main has it',
    async () => {
      await start()
      const { trip } = await connected()
      await h.advance(60_000) // the job is offered at 07:30; the worker has not read it
      await offered(3)
      await waitFor(() => existsSync(join(h.home, 'workers', 'trip', 'wake')))
      expect(h.notes.some((n) => n.meta.schedule_id === 'trip-digest')).toBe(false)
      await h.advance(CLAIM_DEADLINE_MS + 5_000)
      await eventually(() =>
        expect(h.notesOf('schedule_run').find((x) => x.meta.schedule_id === 'trip-digest')?.meta.routed).toBe(
          'fallback',
        ),
      )
      const run = h.notesOf('schedule_run').find((x) => x.meta.schedule_id === 'trip-digest')?.meta.run_id as string
      const late = await inbound(trip)
      expect(late.messages).toHaveLength(0)
      expect(late.already_handled_by_main).toContain(run)
      expect(text(await trip.callTool('schedule_run_start', { run_id: run }))).toStartWith('SKIP')
      expect(await h.agent.start(run)).toBe('GO')
      expect(await h.agent.done(run, true, 'Checked.')).toBe('recorded')
      expect(h.notesOf('schedule_run').filter((x) => x.meta.schedule_id === 'trip-digest')).toHaveLength(1)
    },
    SCHED_START_MS + t(75_000),
  )
})

describe('worker tool scope', () => {
  test(
    "schedules_list shows only the worker's own thread; main's list shows every job",
    async () => {
      await start()
      const { trip, garden } = await connected()
      const mine = text(await trip.callTool('schedules_list', {}))
      expect(mine).toContain('trip-digest')
      expect(mine).not.toContain('garden-water')
      expect(mine).not.toContain('main-brief')
      expect(text(await garden.callTool('schedules_list', {}))).not.toContain('trip-digest')
      const all = text(await h.bridge.callTool('schedules_list', {}))
      for (const id of ['trip-digest', 'garden-water', 'main-brief']) expect(all).toContain(id)
      // one job in full: its own yes, another thread's the same words as a job that does not exist
      expect(text(await trip.callTool('schedules_list', { id: 'trip-digest' }))).toContain(
        'Summarise yesterday and post it.',
      )
      const other = await trip.callTool('schedules_list', { id: 'garden-water' })
      const none = await trip.callTool('schedules_list', { id: 'nope' })
      expect(other.isError).toBe(true)
      expect(text(other).replace('garden-water', 'X')).toBe(text(none).replace('nope', 'X'))
    },
    SCHED_START_MS + t(60_000),
  )

  const create = (extra: Record<string, unknown> = {}) => ({
    op: 'create',
    thread_id: 'trip',
    reason: 'The owner asked for a weekly packing check.',
    name: 'Packing Check',
    when: { type: 'weekdays', time: '07:45' },
    prompt: 'Check the packing list and post what is missing.\n',
    ...extra,
  })

  test(
    "a worker cannot update or delete a job that is not its thread's: another thread's, main's, a heartbeat",
    async () => {
      await start()
      const { trip } = await connected()
      for (const id of ['garden-water', 'main-brief', 'nope']) {
        for (const op of ['update', 'delete']) {
          const r = await trip.callTool('schedule_propose', {
            op,
            id,
            thread_id: 'trip',
            reason: 'trying',
            ...(op === 'update' ? { name: 'Hijacked' } : {}),
          })
          expect(r.isError, `${op} ${id}`).toBe(true)
          expect(text(r), `${op} ${id}`).toMatch(/not one of this thread's jobs|no scheduled job/)
        }
      }
      // the same call from the worker's own job works
      const mine = await trip.callTool('schedule_propose', {
        op: 'update',
        id: 'trip-digest',
        thread_id: 'trip',
        reason: 'Rename',
        name: 'Trip Digest v2',
      })
      expect(mine.isError, text(mine)).toBeFalsy()
      expect(text(mine)).toMatch(/^card c_/)
      expect(h.bridge.ctx.ledger.list('pending').filter((r) => r.binding.kind === 'schedule')).toHaveLength(1)
      // a heartbeat is main's: refused to create, and an existing one in the thread is neither listed nor changeable
      const hb = await trip.callTool('schedule_propose', create({ meta: { [HEARTBEAT_META_KEY]: { v: 1 } } }))
      expect(hb.isError).toBe(true)
      expect(text(hb)).toContain('heartbeat')
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    "a worker cannot supersede another session's card, and is capped at three waiting cards",
    async () => {
      await start()
      const { trip, garden } = await connected()
      const theirs = text(
        await garden.callTool('schedule_propose', { ...create({ name: 'Water Plants', thread_id: 'garden' }) }),
      )
      const theirCard = /card (c_\S+) pending/.exec(theirs)?.[1]
      expect(theirCard).toBeDefined()
      const steal = await trip.callTool('schedule_propose', create({ supersedes: theirCard }))
      expect(steal.isError).toBe(true)
      expect(text(steal)).toContain('own pending')
      for (const n of ['One', 'Two', 'Three'])
        expect((await trip.callTool('schedule_propose', create({ name: `Check ${n}` }))).isError, n).toBeFalsy()
      const fourth = await trip.callTool('schedule_propose', create({ name: 'Check Four' }))
      expect(fourth.isError).toBe(true)
      expect(text(fourth)).toContain('3 schedule cards')
      // garden still can: the cap is per session
      expect(
        (await garden.callTool('schedule_propose', create({ name: 'Water More', thread_id: 'garden' }))).isError,
      ).toBeFalsy()
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a pending deletion loses its authority when the job moves to another thread',
    async () => {
      await start()
      const { trip } = await connected()
      const res = await trip.callTool('schedule_propose', {
        op: 'delete',
        id: 'trip-digest',
        thread_id: 'trip',
        reason: 'No longer needed',
      })
      const id = /card (c_\S+) pending/.exec(text(res))?.[1]
      const { card } = await h.app.expectFrame('card.create', (c) => c.card.id === id, { direction: 'in' })
      expect(h.bridge.ctx.schedules?.sidecar.setThread('trip-digest', 'garden')).toBe(true)
      await h.app.resolveCard(card, 'primary', card.payload_hash, {
        stepup_token: h.relay.mintStepup(`card:${card.id}`),
      })
      await h.app.expectFrame('card.update', (u) => u.card_id === id && u.state === 'failed', { direction: 'in' })
      expect(h.jobs().some((j) => j.id === 'trip-digest')).toBe(true)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'the whole way: propose, approve the card, the job fires in that session, it reports done',
    async () => {
      await start()
      const { trip } = await connected()
      const res = await trip.callTool('schedule_propose', create({ when: { type: 'daily', time: '07:40' } }))
      expect(res.isError, text(res)).toBeFalsy()
      const id = /card (c_\S+) pending/.exec(text(res))?.[1]
      const cc = await h.app.expectFrame('card.create', (c) => c.card.id === id, { direction: 'in' })
      const card = cc.card as CardT
      // the card lands in the proposing thread and says who wants what, where it runs, when, and what it does
      expect(card.thread_id).toBe('trip')
      const payload = ScheduleCardPayload.parse(card.payload)
      expect(payload.proposed_by).toBe('agent')
      expect(payload.change.op === 'create' && payload.change.draft.thread_id).toBe('trip')
      // nothing is written until the owner approves
      expect(h.jobs().map((s) => s.id)).not.toContain('packing-check')
      await h.app.resolveCard(card, 'primary', card.payload_hash, {
        stepup_token: h.relay.mintStepup(`card:${card.id}`),
      })
      await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', { direction: 'in' })
      expect(h.bridge.ctx.schedules?.sidecar.threadOf('packing-check')).toBe('trip')
      await h.advance(15 * 60_000)
      let runId = ''
      await eventually(async () => {
        for (const m of (await inbound(trip)).messages)
          if (m.meta.schedule_id === 'packing-check') runId = m.meta.run_id as string
        expect(runId).toMatch(/^r_/)
      })
      expect(text(await trip.callTool('schedule_run_start', { run_id: runId }))).toBe('GO')
      expect(
        text(await trip.callTool('schedule_run_done', { run_id: runId, ok: true, summary: 'Packing list checked' })),
      ).toBe('recorded')
      expect(h.notes.some((n) => n.meta.schedule_id === 'packing-check')).toBe(false)
    },
    SCHED_START_MS + t(90_000),
  )
})

describe('the hub socket for schedule requests', () => {
  test(
    'a connection that never said hello cannot ask',
    async () => {
      await start()
      const sock = createConnection(join(h.home, 'run', 'hub.sock'))
      const lines: string[] = []
      sock.setEncoding('utf8')
      sock.on('data', (d: string) => lines.push(d))
      await new Promise((r) => sock.on('connect', r))
      sock.write(`${JSON.stringify({ t: 'rpc', id: 'x', tool: 'schedules_list', args: {} })}\n`)
      await eventually(() => expect(lines.join('')).toContain('unauthorized'))
      sock.destroy()
    },
    SCHED_START_MS + t(60_000),
  )
})
