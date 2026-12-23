// How long a thread's own session gets to pick up a routed message before the main session takes it: ten minutes for a
// session that is alive (busy, mid-turn, compacting, or not typeable right now), three for one being started for the
// message, none for a thread with no session. Real bridge over the FakeRelay with a fake clock; the long jumps use
// clock.set, only short moves use advance. No real claude.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { pgidOf } from '../src/hub/server.ts'
import { nullLogger } from '../src/log.ts'
import { goneRows } from '../src/router/reasons.ts'
import { advanceSteps, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

const NONCE = 'test-nonce-0123456789abcdef'
const MIN = 60_000
let h: Harness | undefined
let fake: ReturnType<typeof fakeClock> | undefined
let shown = 'live' // the state the test wrote for the thread's session
let extra: Record<string, unknown> = {} // and what else its entry says (pointer_hold, needs_you)
let top: Record<string, unknown> = {} // and what else the file says at its top (unreadable_threads)
let worker: Bridge | undefined
afterEach(async () => {
  top = {}
  await worker?.stop()
  worker = undefined
  await h?.stop()
  h = undefined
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

function writeWorkers(home: string, now: number, state: string, beatAt = now) {
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      ...top,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(beatAt).toISOString(),
        workers_supported: true,
        reads_control: true,
      },
      threads: {
        trip: {
          state,
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid) as number,
          cwd: home,
          error: state === 'failed' ? { code: 'crash_loop', message: 'it keeps stopping' } : null,
          ...extra,
        },
      },
    }),
  )
}

async function hub(clock: ReturnType<typeof fakeClock>, state: string, more: Record<string, unknown> = {}) {
  extra = more
  h = await startHarness({
    clock,
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, thread('trip', 'Trip', { session: 'dedicated' })],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  shown = state
  fake = clock
  writeWorkers(h.home, clock.now(), state)
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  return h
}

async function startWorker(hh: Harness) {
  writeWorkers(hh.home, fake?.now() ?? Date.now(), shown) // the hub checks the heartbeat on its (fake) clock
  worker = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  const ok = await worker.startWorker()
  expect(ok, `refused: ${JSON.stringify(worker.hubClient?.lastRefusal)}`).toBe(true)
  return worker
}

/** Rewrites workers.json as the supervisor would at `clock.now()` (the heartbeat can be left old with `beatAt`). */
function setEntry(state: string, more: Record<string, unknown> = {}, beatAt?: number) {
  shown = state
  extra = more
  if (h && fake) writeWorkers(h.home, fake.now(), state, beatAt)
}

/** Moves the fake clock to `at`: a long jump with set, then short steps (the supervisor's heartbeat kept fresh) so the bridge's timers keep up. */
async function moveTo(clock: ReturnType<typeof fakeClock>, at: number, beat = true) {
  const left = at - clock.now()
  if (left > 30_000) clock.set(at - 30_000)
  if (beat) setEntry(shown, extra)
  for (let l = Math.min(left, 30_000); l > 0; l -= 10_000) {
    await advanceSteps(clock, Math.min(10_000, l), 10_000)
    if (beat) setEntry(shown, extra)
  }
}

const waitForWake = (hh: Harness, clock: ReturnType<typeof fakeClock>) =>
  waitFor(() => {
    clock.advance(50)
    return existsSync(join(hh.home, 'workers', 'trip', 'wake'))
  }, 4000)

const statuses = (hh: Harness) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'status')
    .map((r) => r.frame as { thread_id: string; state: string; label?: string })
    .filter((f) => f.thread_id === 'trip')
const lastStatus = (hh: Harness) => statuses(hh).at(-1)
const BUSY_LINE = "Trip is busy; it'll see this when it's free."
const at = '2026-11-13T12:00:00.000Z'

/** Waits (nudging the fake clock so the hub's poll runs) for the thread's newest status frame to satisfy `ok`. */
const waitStatus = (
  hh: Harness,
  clock: ReturnType<typeof fakeClock>,
  ok: (f?: { state: string; label?: string }) => boolean,
  what: string,
) =>
  waitFor(
    () => {
      clock.advance(1_000)
      return ok(lastStatus(hh))
    },
    4000,
    what,
  )

/** The system rows posted in the thread (what the owner reads). */
const systemRows = (hh: Harness) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'reply')
    .map((r) => (r.frame as { message: { author: string; text?: string } }).message)
    .filter((m) => m.author === 'system')
    .map((m) => m.text ?? '')

/** The offer cards the bridge made ("<thread> can't answer right now ..."): what an owner message that was not picked up now gets instead of going to Main. */
const offerCards = (hh: Harness) =>
  hh.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create')
    .map((r) => (r.frame as { card: { id: string; title: string; body?: string; payload?: unknown } }).card)
    .filter((c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object')
    // a durable frame is sent again until it is acknowledged: one card is one id
    .filter((c, i, all) => all.findIndex((o) => o.id === c.id) === i)
const offerText = (hh: Harness) => offerCards(hh).map((c) => `${c.title} ${c.body ?? ''}`)
/** waitNotes' counterpart: waits (nudging the fake clock) for the offer card, which is where Main's old fallback row went. */
const gotOffer = (hh: Harness, clock: ReturnType<typeof fakeClock>, n = 1) =>
  waitFor(
    () => {
      clock.advance(50)
      return offerCards(hh).length >= n
    },
    4000,
    `${n} offer card(s) (have ${offerCards(hh).length})`,
  )

async function readInbound(w: Bridge) {
  return JSON.parse((await w.callTool('read_inbound', {})).content[0]?.text ?? '{}')
}

describe('a session that is alive gets ten minutes', () => {
  for (const state of ['busy', 'live'])
    test(`${state}: not taken at 9:59, taken at 10:00, once`, async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, state)
      const t0 = clock.now()
      await hh.app.sendMessage('trip', 'Book it')
      await waitForWake(hh, clock)
      await moveTo(clock, t0 + 10 * MIN - 1_000)
      await sleep(100) // timing-ok: a negative check, nothing may arrive; the hub reacts in-process
      expect(hh.notes).toHaveLength(0)
      await moveTo(clock, t0 + 10 * MIN)
      await gotOffer(hh, clock)
      expect(hh.notes).toHaveLength(0) // parked for the owner, not given to Main
      await advanceSteps(clock, 2 * MIN, 30_000)
      expect(hh.notes).toHaveLength(0)
      expect(offerCards(hh)).toHaveLength(1)
    })
})

describe('a session being started for the message gets three minutes', () => {
  for (const state of ['parked', 'off'])
    test(`${state}: not taken at 2:59 (not dead: the start is expected), taken at 3:00`, async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, state)
      const t0 = clock.now()
      await hh.app.sendMessage('trip', 'Book it')
      await waitForWake(hh, clock)
      await moveTo(clock, t0 + 3 * MIN - 1_000)
      await sleep(100) // timing-ok: a negative check, nothing may arrive; the hub reacts in-process
      expect(hh.notes).toHaveLength(0)
      await moveTo(clock, t0 + 3 * MIN)
      await gotOffer(hh, clock)
      expect(hh.notes).toHaveLength(0)
    })
})

describe('no session at all: the owner is offered Main at once', () => {
  for (const state of ['failed', 'stopping'])
    test(state, async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, state)
      await hh.app.sendMessage('trip', 'Book it')
      await gotOffer(hh, clock)
      expect(hh.notes).toHaveLength(0)
      expect(existsSync(join(hh.home, 'workers', 'trip', 'wake'))).toBe(false)
    })
})

describe('a session that dies while a message waits: the owner is offered Main then, not at the deadline', () => {
  for (const dead of ['failed', 'stopping'])
    test(`busy, then ${dead} at 1 minute: main has it by 2 minutes; nothing says "was busy"`, async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, 'busy')
      const t0 = clock.now()
      await hh.app.sendMessage('trip', 'Book it')
      await waitForWake(hh, clock)
      await moveTo(clock, t0 + 1 * MIN)
      await sleep(100) // timing-ok: a negative check, nothing may arrive; the hub reacts in-process
      expect(hh.notes).toHaveLength(0)
      setEntry(dead) // the heartbeat stays fresh: only the session died
      await moveTo(clock, t0 + 2 * MIN)
      await gotOffer(hh, clock)
      expect(hh.notes).toHaveLength(0)
      expect(offerText(hh).some((x) => x.includes('busy'))).toBe(false)
      await moveTo(clock, t0 + 11 * MIN)
      expect(hh.notes).toHaveLength(0)
      expect(offerCards(hh)).toHaveLength(1) // never twice
    })
})

describe('never both', () => {
  test('the session starts taking messages again at 5 minutes and claims it: main never answers', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, 'busy')
    const t0 = clock.now()
    const sent = await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await moveTo(clock, t0 + 5 * MIN)
    const w = await startWorker(hh)
    const r = await readInbound(w)
    expect(r.messages).toHaveLength(1)
    expect(r.messages[0].meta.message_id).toBe(sent.client_msg_id)
    await moveTo(clock, t0 + 11 * MIN)
    await sleep(100) // timing-ok: a negative check, nothing may arrive; the hub reacts in-process
    expect(hh.notes).toHaveLength(0)
  })

  test('parked at 10 minutes: Main does not get it; a session that comes back still reads it, and Main never has it', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, 'busy')
    const t0 = clock.now()
    const sent = await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await moveTo(clock, t0 + 10 * MIN)
    await gotOffer(hh, clock)
    const w = await startWorker(hh)
    const r = await readInbound(w)
    expect(r.messages.map((m: { meta: { message_id: string } }) => m.meta.message_id)).toEqual([sent.client_msg_id])
    expect(r.already_handled_by_main ?? []).toEqual([])
    expect(hh.notes).toHaveLength(0)
  })
})

describe('the phone is not silent while a message waits for a session that is alive', () => {
  test(
    'busy: the busy line, taken down with idle (not working) when the session claims it',
    async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, 'busy')
      await hh.app.sendMessage('trip', 'Book it')
      await waitForWake(hh, clock)
      await waitFor(() => statuses(hh).some((s) => s.label === BUSY_LINE), 4000, 'the busy line')
      expect(statuses(hh).find((s) => s.label === BUSY_LINE)?.state).toBe('working')
      const w = await startWorker(hh)
      await readInbound(w)
      await waitStatus(hh, clock, (f) => f?.state === 'idle', 'idle after the claim')
      expect(lastStatus(hh)).toMatchObject({ state: 'idle' })
      expect(lastStatus(hh)?.label).toBeUndefined()
      // a later poll sends nothing more: nothing waits there now
      const n = statuses(hh).length
      await advanceSteps(clock, 30_000, 10_000)
      expect(statuses(hh)).toHaveLength(n)
    },
    t(60_000),
  )

  test(
    'busy: at the deadline the line goes idle, and ONE offer card says it was busy; Main is not given the message',
    async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, 'busy')
      const t0 = clock.now()
      await hh.app.sendMessage('trip', 'Book it')
      await waitForWake(hh, clock)
      await waitFor(() => statuses(hh).some((s) => s.label === BUSY_LINE), 4000, 'the busy line')
      await moveTo(clock, t0 + 10 * MIN)
      await gotOffer(hh, clock)
      await waitStatus(hh, clock, (f) => f?.state === 'idle', 'idle after it was parked')
      expect(offerText(hh)).toHaveLength(1)
      expect(offerText(hh)[0]).toContain('it was busy')
      expect(hh.notes).toHaveLength(0)
      expect(systemRows(hh).filter((x) => x.includes('main agent answered'))).toHaveLength(0)
    },
    t(60_000),
  )
})

describe('a card tap held for a session that does not claim it is parked at the deadline and offered to the owner', () => {
  test(
    'nothing before 10 minutes; at the deadline the owner is offered Main (with Drop it), and nothing reaches Main by itself',
    async () => {
      const clock = fakeClock(new Date().toISOString())
      const hh = await hub(clock, 'busy')
      const t0 = clock.now()
      const w = await startWorker(hh)
      const res = await w.callTool('card', {
        thread_id: 'trip',
        kind: 'decision',
        title: 'Book the hotel',
        primary_label: 'Book',
        kill_label: 'Kill it',
        risk: 'low',
        origin: 'chat',
        destination: [],
      })
      expect(res.isError, res.content[0]?.text).toBeFalsy()
      const created = await hh.relay.expectFrame('card.create', (f) => f.card.thread_id === 'trip', {
        direction: 'from_bridge',
      })
      const sentToMain: Array<{ meta: Record<string, unknown> }> = []
      hh.bridge.setEmit(async (n) => {
        sentToMain.push(n as never)
      })
      await hh.app.resolveCard(created.card, 'kill', created.card.payload_hash)
      await waitForWake(hh, clock)
      await moveTo(clock, t0 + 10 * MIN - 1_000)
      expect(sentToMain).toHaveLength(0)
      await moveTo(clock, t0 + 10 * MIN + 1_000)
      await gotOffer(hh, clock)
      expect(offerText(hh)[0]).toContain('your answer')
      await advanceSteps(clock, 2 * MIN, 30_000)
      expect(sentToMain).toHaveLength(0)
      expect(offerText(hh)).toHaveLength(1)
    },
    t(60_000),
  )
})

const wakePath = (hh: Harness) => join(hh.home, 'workers', 'trip', 'wake')

describe('a session that dies after its pointer was typed and before it read the message', () => {
  /** busy for a minute (seen), then the entry goes to `after` with `more` and the supervisor's wake file is taken (deleted). */
  async function died(after: string, more: Record<string, unknown>) {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, 'busy')
    const t0 = clock.now()
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await moveTo(clock, t0 + 1 * MIN)
    unlinkSync(wakePath(hh)) // the supervisor took the first wake
    setEntry(after, more)
    return { clock, hh, t0 }
  }

  test('parked after a crash: the hub writes the wake again, once; main is not given it', async () => {
    const { clock, hh, t0 } = await died('parked', { stopped_why: 'crash' })
    await waitForWake(hh, clock)
    unlinkSync(wakePath(hh)) // taken again by the supervisor, which has not resumed the session yet
    await moveTo(clock, t0 + 4 * MIN)
    expect(existsSync(wakePath(hh)), 'a third wake for one death').toBe(false)
    expect(hh.notes).toHaveLength(0)
  })

  test('the second death is offered to the owner at once (not given to main); no third wake', async () => {
    const { clock, hh, t0 } = await died('parked', { stopped_why: 'crash' })
    await waitForWake(hh, clock)
    unlinkSync(wakePath(hh))
    setEntry('live') // the supervisor resumed it
    await moveTo(clock, t0 + 2 * MIN)
    setEntry('parked', { stopped_why: 'crash' }) // and it died again before reading
    await moveTo(clock, t0 + 4 * MIN)
    await gotOffer(hh, clock)
    expect(hh.notes).toHaveLength(0)
    expect(existsSync(wakePath(hh))).toBe(false)
    expect(systemRows(hh).some((x) => x.includes("Thread session didn't pick this up"))).toBe(false) // the card says it now
    await moveTo(clock, t0 + 12 * MIN)
    expect(hh.notes).toHaveLength(0)
    expect(offerCards(hh)).toHaveLength(1) // one card, not one per look
  })

  test('parked by the owner (stopped_why owner): not restarted, and the owner is offered Main at once', async () => {
    const { clock, hh, t0 } = await died('parked', { stopped_why: 'owner' })
    await moveTo(clock, t0 + 2 * MIN)
    await gotOffer(hh, clock)
    expect(hh.notes).toHaveLength(0)
    expect(existsSync(wakePath(hh)), 'a session the owner stopped was woken').toBe(false)
  })

  test('a session that was only ever asked to start (parked, never seen live) is not woken again', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, 'parked')
    const t0 = clock.now()
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    unlinkSync(wakePath(hh))
    await moveTo(clock, t0 + 2 * MIN)
    expect(existsSync(wakePath(hh))).toBe(false)
    expect(hh.notes).toHaveLength(0)
  })

  test('a claimed message is never woken for: the session read it, then parked', async () => {
    const { clock, hh, t0 } = await died('live', {})
    const w = await startWorker(hh)
    expect((await readInbound(w)).messages).toHaveLength(1)
    setEntry('parked', { stopped_why: 'crash' })
    await moveTo(clock, t0 + 4 * MIN)
    expect(existsSync(wakePath(hh))).toBe(false)
    expect(hh.notes).toHaveLength(0)
  })
})

describe('a supervisor heartbeat counts as gone only when the same stale one was seen on an earlier poll', () => {
  const now = 1_000_000
  const file = (beat: number) =>
    ({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date(beat).toISOString(), workers_supported: true },
      threads: {},
      unavailable: [],
    }) as never
  const row = { message_id: 'm1', thread_id: 'trip', notification: { content: 'x', meta: {} } } as never
  const reach = () => ({ to: 'fallback', reason: 'worker_unavailable' }) as never
  test('stale past the grace once: nothing; confirmed: the message goes to main', () => {
    expect(goneRows(file(now - 60_000), now, [row], reach, false)).toHaveLength(0)
    expect(goneRows(file(now - 60_000), now, [row], reach, true)).toHaveLength(1)
  })
})

describe('a parked session the hub would not start is offered to the owner with that reason, not a re-wake (R2-1)', () => {
  test('unavailable entry: the owner is offered Main, no re-wake; and a thread that is merely parked is woken', async () => {
    const clock = fakeClock(new Date().toISOString())
    const hh = await hub(clock, 'busy')
    const t0 = clock.now()
    await hh.app.sendMessage('trip', 'Book it')
    await waitForWake(hh, clock)
    await moveTo(clock, t0 + 1 * MIN)
    unlinkSync(wakePath(hh))
    setEntry('parked', { stopped_why: 'crash' })
    // the supervisor says it set this entry aside: the hub could not start it, so a re-wake would sit there unread
    top = { unreadable_threads: { trip: { at: new Date(clock.now()).toISOString() } } }
    await moveTo(clock, t0 + 3 * MIN)
    await gotOffer(hh, clock)
    expect(hh.notes).toHaveLength(0)
    expect(existsSync(wakePath(hh)), 'a re-wake for a session the hub cannot start').toBe(false)
  })
})
