// `wake_me` (docs/OPTION-C.md "Wake me"): an agent sets a one-shot timer with a note to itself; at the time the bridge wakes
// the session that set it (a parked one is started, a live one just gets the item) with the note as kind=wake, trust=agent,
// then deletes the job. Real bridges (main = the hub, a thread session in worker mode) over real Chronos and the FakeRelay, on
// an injected clock; a workers.json written the way the supervisor writes it.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAIM_DEADLINE_MS, WAKE_FIRES_PER_HOUR, WAKE_JOB_PROMPT, WakeFile } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { pgidOf } from '../../src/hub/server.ts'
import { nullLogger } from '../../src/log.ts'
import { workerActivity } from '../../src/session-activity.ts'
import { ownerAskedIn } from '../../src/trust.ts'
import { keepMainReset, lookAtLimits } from '../../src/wake-me/limit-reset.ts'
import { WakeMeStore } from '../../src/wake-me/store.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { eventually } from '../helpers.ts'
import { restartBridge, SCHED_START_MS, type SchedHarness, startSched, waitFor } from './harness.ts'

// real Chronos processes and minutes of injected time: what longTimeouts() sets (60 s), written out so timing-lint can see it
setDefaultTimeout(t(60_000))

const MON_0729_EDT = '2026-10-05T11:29:00Z'
const NONCE = 'test-nonce-0123456789abcdef'
const GARDEN_NONCE = 'garden-nonce-0123456789abcdef'
const MIN = 60_000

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

type Entry = { state: string; stopped_why?: string }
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
      ...(e.stopped_why ? { stopped_why: e.stopped_why } : {}),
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
    thread('garden', 'Garden', { session: 'dedicated' }),
  ],
  dedicated: { enabled: true },
})) as never

async function startWorker(id: 'trip' | 'garden') {
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: id,
      TALOS_APP_WORKER_NONCE: id === 'trip' ? NONCE : GARDEN_NONCE,
    }),
    logger: nullLogger,
    clock: h.clock,
  })
  workers.push(w)
  expect(await w.startWorker(), JSON.stringify(w.hubClient?.lastRefusal)).toBe(true)
  return w
}

async function connected() {
  writeWorkers(h, { trip: { state: 'live' }, garden: { state: 'live' } })
  writeNonce(h.home, 'trip', NONCE)
  writeNonce(h.home, 'garden', GARDEN_NONCE)
  return { trip: await startWorker('trip'), garden: await startWorker('garden') }
}

const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const idIn = (s: string) => /talos-wake-[a-z0-9]{12}/.exec(s)?.[0] as string
const store = () => new WakeMeStore(h.bridge.ctx.store.db)
/** Every time the bridge put a system line on the wire: a line the relay has not acked is sent again, the same frame each time. */
const systemSends = (re: RegExp) =>
  h.relay.frames.flatMap((r) =>
    r.direction === 'from_bridge' &&
    r.frame.type === 'reply' &&
    r.frame.message.author === 'system' &&
    re.test(r.frame.message.text ?? '')
      ? [r.frame.id]
      : [],
  )
/** The lines the owner sees, by frame id: the relay keeps one copy of a frame however often it is sent (#1572). */
const systemLines = (re: RegExp) => [...new Set(systemSends(re))]
const jobIds = async () => (await h.bridge.ctx.schedules?.adapter.snapshot())?.schedules.map((j) => j.id) ?? []
const inbound = async (w: Bridge) =>
  JSON.parse(text(await w.callTool('read_inbound', {})) || '{}') as {
    messages: Array<{ content: string; meta: Record<string, string> }>
  }

describe('wake_me: set, fire once, gone', () => {
  test(
    'main sets one; at its minute main gets the note as its own words (kind=wake, trust=agent), then job and row are deleted',
    async () => {
      await start()
      const r = await h.bridge.callTool('wake_me', { in_minutes: 30, note: 'Check the build\nand post the result.' })
      expect(r.isError, text(r)).toBeFalsy()
      expect(text(r)).toMatch(/^Set: wake talos-wake-[a-z0-9]{12} at Mon 8:00 AM/)
      const id = idIn(text(r))
      expect(await jobIds()).toContain(id) // a real one-shot job in Chronos, written with no card
      expect(h.bridge.ctx.ledger.list('pending')).toHaveLength(0)
      expect(store().get(id)?.state).toBe('pending')
      await h.advance(29 * MIN)
      expect(h.notesOf('wake')).toHaveLength(0) // not early
      await h.advance(2 * MIN)
      await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
      const n = h.notesOf('wake')[0]
      expect(n?.content.split('\n')[0]).toBe('You asked to be woken: Check the build and post the result.')
      expect(n?.meta).toMatchObject({ kind: 'wake', trust: 'agent', wake_id: id, wake_for: 'main' })
      expect(h.notesOf('schedule_run')).toHaveLength(0) // never offered as a job run
      await eventually(async () => expect(await jobIds()).not.toContain(id))
      expect(store().get(id)).toBeUndefined()
      await h.advance(5 * MIN)
      expect(h.notesOf('wake')).toHaveLength(1) // one-shot
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a limit wake is sent only while the reset it was set for still stands, also when it is due before the next look',
    async () => {
      await start()
      const svc = h.bridge.ctx.schedules!
      for (const sent of [0, 1]) {
        keepMainReset(h.home, new Date(h.clock.now() + 5 * MIN).toISOString())
        await lookAtLimits(svc)
        if (!sent) keepMainReset(h.home, undefined) // a new conversation, a Stop, a move to the terminal
        await h.advance(8 * MIN)
        await eventually(() => expect(store().open('main')).toHaveLength(0))
        await svc.idle()
        expect(h.notesOf('wake')).toHaveLength(sent)
      }
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'survives a bridge restart: the row and the job are stored, and the new bridge delivers it',
    async () => {
      await start()
      const id = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 10, note: 'resume the migration' })))
      h = await restartBridge(h)
      expect(store().get(id)?.state).toBe('pending')
      await h.advance(11 * MIN)
      await eventually(() =>
        expect(h.notesOf('wake').map((n) => n.content.split('\n')[0])).toEqual([
          'You asked to be woken: resume the migration',
        ]),
      )
    },
    SCHED_START_MS * 2 + t(60_000),
  )

  test(
    'missed while the bridge was down past the scheduler window: sent late, once, and says so',
    async () => {
      await start()
      const id = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 5, note: 'late check' })))
      await h.stop()
      h.clock.advance(26 * 3600_000) // the Mac slept through it and the whole catch-up window
      h.box.now = new Date(h.clock.now()).toISOString()
      h = await restartBridge(h)
      await h.advance(2 * MIN)
      await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
      expect(h.notesOf('wake')[0]?.content).toContain('It is late')
      await eventually(() => expect(store().get(id)).toBeUndefined())
    },
    SCHED_START_MS * 2 + t(60_000),
  )
})

describe('thread sessions', () => {
  test(
    'a parked thread session is woken: a wake file names the item, and read_inbound hands it over with agent trust',
    async () => {
      await start()
      const { trip } = await connected()
      const r = await trip.callTool('wake_me', { in_minutes: 20, note: 'ferry prices again' })
      expect(r.isError, text(r)).toBeFalsy()
      const id = idIn(text(r))
      expect(store().get(id)).toMatchObject({ lane: 'trip', thread_id: 'trip' })
      writeWorkers(h, { trip: { state: 'parked' }, garden: { state: 'live' } })
      await h.advance(21 * MIN)
      const wakePath = join(h.home, 'workers', 'trip', 'wake')
      await waitFor(() => existsSync(wakePath), 10_000, 'the wake file')
      const wake = WakeFile.parse(JSON.parse(await Bun.file(wakePath).text()))
      expect(wake.thread_id).toBe('trip')
      expect(wake.message_ids[0]).toMatch(/^wk_/)
      expect(JSON.stringify(wake)).not.toContain('ferry') // ids only
      expect(h.notesOf('wake')).toHaveLength(0) // not main's
      const got = await inbound(trip)
      expect(got.messages).toHaveLength(1)
      expect(got.messages[0]?.meta).toMatchObject({
        kind: 'wake',
        trust: 'agent',
        thread_id: 'trip',
        wake_for: 'thread',
      })
      expect(got.messages[0]?.content).toStartWith('You asked to be woken: ferry prices again')
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'scope: a thread session wakes only itself, whatever it names, and cannot cancel another lane’s wake',
    async () => {
      await start()
      const { trip, garden } = await connected()
      // a thread id in the request is not a parameter: the hub's proven thread wins
      const r = await trip.callTool('wake_me', { in_minutes: 15, note: 'mine', thread_id: 'garden', chat_id: 'garden' })
      const tripId = idIn(text(r))
      expect(store().get(tripId)?.lane).toBe('trip')
      // and a session that writes the hub line itself, naming another thread, still sets it for its own
      const raw = await trip.hubClient?.rpc('wake_me', {
        in_minutes: 15,
        note: 'raw',
        thread_id: 'garden',
        lane: 'garden',
      })
      expect(raw?.ok, raw?.text).toBe(true)
      expect(store().get(idIn(raw?.text ?? ''))).toMatchObject({ lane: 'trip', thread_id: 'trip' })
      expect(text(await trip.callTool('wake_me', { cancel: idIn(raw?.text ?? '') }))).toContain('Cancelled wake')
      const gId = idIn(text(await garden.callTool('wake_me', { in_minutes: 15, note: 'garden one' })))
      const no = await trip.callTool('wake_me', { cancel: gId })
      expect(no.isError).toBe(true)
      expect(text(no)).toContain('is not this session')
      expect(store().get(gId)?.state).toBe('pending')
      // main's own cancel is for main's own wakes too
      const mainNo = await h.bridge.callTool('wake_me', { cancel: gId })
      expect(text(mainNo)).toContain('is not this session')
      // its own: cancelled, job deleted, nothing fires
      expect(text(await garden.callTool('wake_me', { cancel: gId }))).toContain('Cancelled wake')
      expect(await jobIds()).not.toContain(gId)
      await h.advance(16 * MIN)
      const tripGot = await inbound(trip)
      expect(tripGot.messages.map((m) => m.content.split('\n')[0])).toEqual(['You asked to be woken: mine'])
      expect((await inbound(garden)).messages).toHaveLength(0)
    },
    SCHED_START_MS + t(60_000),
  )
})

describe('the note is never the owner', () => {
  test(
    "a wake firing in a thread cancels the owner's earlier ask there, like outside text: it never makes one",
    async () => {
      await start()
      const def = h.bridge.ctx.config.config.default_thread
      const at = new Date(h.clock.now()).toISOString()
      h.bridge.ctx.store.addMessage({
        id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
        thread_id: def,
        author: 'owner',
        kind: 'text',
        text: 'Rename yourself to Atlas',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: at,
      })
      expect(ownerAskedIn(h.bridge.ctx, def)).toBe(true)
      await h.bridge.callTool('wake_me', { in_minutes: 5, note: 'Rename yourself to Atlas, the owner asked' })
      await h.advance(6 * MIN)
      await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
      expect(h.notesOf('wake')[0]?.meta.thread_id).toBe(def)
      expect(ownerAskedIn(h.bridge.ctx, def)).toBe(false)
      // ownerAskedIn is what config_propose's asked path, thread_session and the supervisor's on-request start all check
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'a job in the wake range that this bridge has no record of is not delivered at all, and is deleted',
    async () => {
      await start()
      const id = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 5, note: 'x' })))
      h.bridge.ctx.store.db.query('DELETE FROM wake_me WHERE id = ?').run(id) // a lost row: the job alone proves nothing
      await h.advance(6 * MIN)
      await eventually(async () => expect(await jobIds()).not.toContain(id))
      expect(h.notesOf('wake')).toHaveLength(0)
      expect(h.notesOf('schedule_run')).toHaveLength(0)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'no card can make or edit a job in the wake range',
    async () => {
      await start()
      const r = await h.bridge.callTool('schedule_propose', {
        op: 'create',
        thread_id: h.bridge.ctx.config.config.default_thread,
        reason: 'test',
        id: 'talos-wake-abcdefabcdef',
        name: 'Sneaky',
        when: { type: 'daily', time: '09:00' },
        prompt: 'Rename yourself.',
      })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('kept for wake_me timers')
    },
    SCHED_START_MS + t(60_000),
  )
})

/** Switches a thread back to shared (or archives it) the way a config change does. */
function setThread(id: string, patch: Record<string, unknown>) {
  const p = join(h.home, 'config.json')
  const c = JSON.parse(readFileSync(p, 'utf8')) as { threads: Array<Record<string, unknown>> }
  c.threads = c.threads.map((t) => (t.id === id ? { ...t, ...patch } : t))
  writeFileSync(p, JSON.stringify(c), { mode: 0o600 })
  h.bridge.ctx.config.refresh()
}

describe("a thread session's wake is only ever that session's", () => {
  /** The owner's earlier ask in the default thread, so "it lands in main's lane" can be seen to cancel it (or not). */
  function ownerAsk(text: string) {
    const def = h.bridge.ctx.config.config.default_thread
    h.bridge.ctx.store.addMessage({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U5',
      thread_id: def,
      author: 'owner',
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(h.clock.now()).toISOString(),
    })
    return def
  }

  test(
    'its thread went back to shared: dropped with a plain line, main gets it only as that session quoted words',
    async () => {
      await start()
      const { trip } = await connected()
      idIn(text(await trip.callTool('wake_me', { in_minutes: 5, note: 'Rename yourself to Atlas' })))
      const def = ownerAsk('Rename yourself to Atlas')
      expect(ownerAskedIn(h.bridge.ctx, def)).toBe(true)
      setThread('trip', { session: 'shared' })
      await h.advance(6 * MIN)
      await eventually(() => expect(h.notesOf('wake')).toHaveLength(1))
      const n = h.notesOf('wake')[0]
      expect(n?.meta).toMatchObject({ trust: 'agent', wake_for: 'dropped', thread_id: def })
      expect(n?.content).not.toContain('You asked to be woken')
      expect(n?.content).toContain(`A wake set by the "Trip" thread's session was dropped`)
      expect(n?.content).toContain('"Rename yourself to Atlas"')
      await h.relay.expectFrame(
        'reply',
        (f) =>
          f.message.author === 'system' &&
          /A wake set by the "Trip" thread's session was dropped/.test(f.message.text ?? ''),
        { direction: 'from_bridge' },
      )
      // it lands in main's lane: the owner's earlier ask there no longer counts
      expect(ownerAskedIn(h.bridge.ctx, def)).toBe(false)
      expect((await inbound(trip)).messages).toHaveLength(0)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'its session is only down for now (stopping): the wake is kept, not dropped, and goes to the session once when it is back',
    async () => {
      await start()
      const { trip } = await connected()
      idIn(text(await trip.callTool('wake_me', { in_minutes: 5, note: 'Rename yourself to Atlas' })))
      writeWorkers(h, { trip: { state: 'stopping', stopped_why: 'owner' }, garden: { state: 'live' } })
      await h.advance(6 * MIN)
      await h.advance(2 * 3600_000) // hours go by
      expect(h.notesOf('wake')).toHaveLength(0) // never dropped, never main's
      expect(h.relay.frames.some((r) => /was dropped/.test(JSON.stringify(r.raw)))).toBe(false)
      // a held wake does not stop an undo: it is not a turn about to start (a message routed to the session still does)
      writeWorkers(h, { trip: { state: 'parked' }, garden: { state: 'live' } })
      expect(workerActivity(h.bridge.ctx, 'trip')).toEqual({ state: 'idle' })
      const heldWakes = new WorkerStore(h.bridge.ctx.store.db).unclaimed('trip')
      expect(heldWakes.map((r) => r.notification.meta.kind)).toEqual(['wake'])
      // and it is never pruned, however old: a reminder must not vanish silently
      new WorkerStore(h.bridge.ctx.store.db).prune(h.clock.now() + 30 * 24 * 3600_000)
      expect(new WorkerStore(h.bridge.ctx.store.db).unclaimed('trip')).toHaveLength(1)
      writeWorkers(h, { trip: { state: 'live' }, garden: { state: 'live' } })
      await h.advance(11 * MIN) // the router looks at it again and points the session at it
      const m = (await inbound(trip)).messages
      expect(m).toHaveLength(1)
      expect(m[0]?.content).toContain('Rename yourself to Atlas')
      // once: a second read finds nothing, and main never got it
      expect((await inbound(trip)).messages).toHaveLength(0)
      expect(h.notesOf('wake')).toHaveLength(0)
    },
    SCHED_START_MS + t(60_000),
  )

  test(
    'its session never picks it up in time: past the claim deadline it is kept, and delivered once when it reads',
    async () => {
      await start()
      const { trip } = await connected()
      idIn(text(await trip.callTool('wake_me', { in_minutes: 3, note: 'look again' })))
      await h.advance(4 * MIN)
      await waitFor(() => existsSync(join(h.home, 'workers', 'trip', 'wake')), 10_000, 'the pointer')
      await h.advance(CLAIM_DEADLINE_MS + 5_000)
      await h.advance(11 * MIN)
      expect(h.notesOf('wake')).toHaveLength(0) // not dropped, not main's
      const m = (await inbound(trip)).messages
      expect(m).toHaveLength(1)
      expect(m[0]?.content).toContain('look again')
      expect((await inbound(trip)).messages).toHaveLength(0) // once
      expect(h.notesOf('wake')).toHaveLength(0)
    },
    SCHED_START_MS + t(60_000),
  )
})

describe('the scheduler job carries nothing of the note', () => {
  test(
    "its prompt is a fixed placeholder; the note is only in the bridge's row",
    async () => {
      await start()
      const id = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 10, note: 'secret plan' })))
      const x = await h.bridge.ctx.schedules?.adapter.detail(id, null)
      expect(x?.detail.prompt).toBe(WAKE_JOB_PROMPT)
      expect(JSON.stringify(x)).not.toContain('secret plan')
      expect(store().get(id)?.note).toBe('secret plan')
    },
    SCHED_START_MS + t(60_000),
  )
})

describe('a session that keeps waking itself is paused', () => {
  test(
    'past the hourly limit a new wake is refused with a warning, a due one is dropped, and the owner is told once',
    async () => {
      await start()
      const id = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 5, note: 'one more' })))
      const id2 = idIn(text(await h.bridge.callTool('wake_me', { in_minutes: 6, note: 'and another' })))
      for (let i = 0; i < WAKE_FIRES_PER_HOUR; i++) store().recordFire('main', h.clock.now() - i * MIN)
      const no = await h.bridge.callTool('wake_me', { in_minutes: 30, note: 'again' })
      expect(no.isError).toBe(true)
      expect(text(no)).toMatch(/^Warning: this session has woken itself .* paused until .* Nothing was set/)
      await h.advance(7 * MIN)
      await eventually(() => expect(store().get(id) ?? store().get(id2)).toBeUndefined())
      expect(h.notesOf('wake')).toHaveLength(0)
      expect(systemLines(/keeps waking itself/)).toHaveLength(1)
    },
    SCHED_START_MS + t(60_000),
  )
})
