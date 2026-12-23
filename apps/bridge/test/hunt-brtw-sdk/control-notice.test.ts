// HUNT: the reader of a thread's control wakes is "the place of record" and "posts a notice in the thread for every control it carries
// out" (packages/protocol/src/wake-decision.ts; the pane reader does it in worker-lifecycle/wake-reader.ts). For an SDK thread the
// reader is sdk-thread/wiring.ts tick(): it posts `decision.notice` only on a refusal and drops it when the control is taken.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerPostOutcome as PostOutcome, WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner, type SdkWiringPieces } from '../../src/sdk-thread/wiring.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}
const dirs: string[] = []
const stops: Array<() => void> = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

const goodPlan: SdkWiringPieces['plan'] = (r) => ({
  launch: {
    session: `t-${r.thread.id}`,
    argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
    cwd: r.thread.cwd,
    env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
  },
  settingsJSON: '{}',
  cwd: r.thread.cwd,
})

type Opts = {
  plan?: SdkWiringPieces['plan']
  maxLive?: () => number | null
  elsewhere?: () => number
  post?: (text: string) => PostOutcome
  /** The child never answers an interrupt: a session that is ended takes its whole bound (`stopping`). */
  interruptNever?: boolean
  pieces?: Partial<SdkWiringPieces>
  /** The home of an earlier rig: the bridge that comes after it. */
  home?: string
}
function rig(o: Opts = {}) {
  const home = o.home ?? realpathSync(mkdtempSync(join(tmpdir(), 'hunt-brtw-ctl-')))
  if (!o.home) dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery(o.interruptNever ? { interruptNever: true } : {})
  const posts: string[] = []
  /** The lines of `posts` that went out without a push or an unread count. */
  const quiet: string[] = []
  /** The session id of each start, in order, and whether it went on with a saved conversation. */
  const starts: Array<[id: string, resume: boolean]> = []
  let n = 0
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads: () => [SDK],
    plan: (r) => {
      starts.push([r.sessionId, r.resume])
      return (o.plan ?? goodPlan)(r)
    },
    post: async (_t, text, q) => {
      posts.push(text)
      if (q) quiet.push(text)
      return o.post?.(text) ?? 'sent'
    },
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sessionSaved: () => true,
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    maxLive: o.maxLive ?? (() => null),
    liveElsewhere: o.elsewhere ?? (() => 0),
    audit: () => undefined,
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
    ...o.pieces,
  })
  stops.push(() => w.runner.detach())
  const control = (action: 'park' | 'restart' | 'resume' | 'fresh', reason: 'control' | 'governor' = 'control') =>
    writeControl(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: clock.iso(),
      reason,
      action,
      ...(reason === 'control' ? { by: 'owner' as const } : {}),
    })
  const wake = () =>
    writeWake(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
  const pass = async () => {
    await w.tick()
    await flush()
  }
  /** A session that ran one turn and waits (idle). */
  const idle = async () => {
    await w.runner.restore()
    wake()
    await pass()
    sdk.last().finishTurn()
    await flush()
    expect(w.runner.stateOf('trip')).toBe('idle')
    posts.length = 0
  }
  return { home, clock, sdk, posts, quiet, starts, w, control, wake, pass, idle }
}

it('a park the owner asked for is confirmed in the thread once carried out (as a pane thread does)', async () => {
  const x = rig()
  await x.w.runner.restore()
  x.wake()
  await x.w.tick()
  await flush()
  x.sdk.last().finishTurn()
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('idle')
  x.posts.length = 0
  x.control('park')
  await x.w.tick()
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('parked')
  expect(x.posts).toEqual(["Talos parked this thread's session (a session control)."])
})

const DONE = {
  restart: "Talos restarted this thread's session (a session control).",
  resume: "Talos resumed this thread's session (a session control).",
  fresh:
    'Talos started a fresh conversation for this thread (a session control). The old conversation is no longer loaded; its transcript is kept on this computer.',
  park: "Talos parked this thread's session (a session control).",
}
const STARTS = ['restart', 'fresh', 'resume'] as const
type Start = (typeof STARTS)[number]
const SID = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
const SLOT = 'every session slot was in use'
/** What a start that did not come up says: what is so already, never what the wait will come to. */
const notUp = (action: Start, why: string) =>
  action === 'fresh'
    ? `Talos set this thread's old conversation aside (a session control); its transcript is kept on this computer. New messages go to a fresh conversation. Its session could not start right away: ${why}. If it has not started since, send a message to try again.`
    : `Talos could not ${action} this thread's session right away (a session control): ${why}. If it has not started since, send a message to try again.`
const KEPT = (why: string) =>
  `Talos did not start a fresh conversation for this thread (a session control): ${why}. The old conversation is kept. Ask again to try once more.`

/** An idle session for restart and fresh, a parked one for resume (a resume of a live session starts nothing). */
async function ready(x: ReturnType<typeof rig>, action: Start) {
  await x.idle()
  if (action !== 'resume') return
  await x.w.runner.park('trip', 'owner')
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('parked')
}
/** Time passes with the supervisor's tick, until a hold has run out. */
async function outlastHold(x: ReturnType<typeof rig>) {
  for (let i = 0; i < 6; i++) {
    x.clock.advance(30_000)
    await flush()
    await x.pass()
  }
}

for (const action of STARTS) {
  it(`a ${action} that starts says so once`, async () => {
    const x = rig()
    await ready(x, action)
    x.control(action)
    await x.pass()
    await x.pass()
    expect(x.posts).toEqual([DONE[action]])
    expect(x.starts.at(-1)).toEqual(action === 'fresh' ? [SID(2), false] : [SID(1), true])
  })

  it(`a ${action} whose start fails says that, never that it was done`, async () => {
    let refuse = false
    const x = rig({ plan: (r) => (refuse ? { refused: { code: 'start_failed', detail: 'no' } } : goodPlan(r)) })
    await ready(x, action)
    refuse = true
    x.control(action)
    await x.pass()
    await x.pass()
    expect(x.w.runner.stateOf('trip')).toBe('failed')
    expect(x.posts).toEqual([notUp(action, 'the session did not start')])
  })

  // the one line is true whatever becomes of the wait: it starts, it runs out, the owner stops it, the bridge restarts
  for (const end of ['starts', 'runs out', 'is stopped', 'meets a bridge restart'] as const)
    it(`a ${action} held for a slot, whose wait ${end}, says one line, and the conversation is as it says`, async () => {
      let others = 0
      const o: Opts = { maxLive: () => 1, elsewhere: () => others }
      const x = rig(o)
      await ready(x, action)
      others = 1
      x.control(action)
      await x.pass()
      if (end === 'runs out') await outlastHold(x)
      if (end === 'is stopped') await x.w.runner.stop('trip')
      others = 0
      let y = x
      if (end === 'meets a bridge restart') {
        x.w.runner.detach()
        y = rig({ ...o, home: x.home, pieces: { newSessionId: () => SID(2) } })
        await y.w.runner.restore()
      } else if (end === 'starts') {
        x.clock.advance(30_000)
        await flush()
        expect(x.w.runner.stateOf('trip')).toBe('idle')
      }
      y.wake()
      await y.pass()
      expect(y.w.runner.stateOf('trip')).toBe('running')
      expect([...x.posts, ...(y === x ? [] : y.posts)]).toEqual([notUp(action, SLOT)])
      expect(y.starts.at(-1)).toEqual(action === 'fresh' ? [SID(2), false] : [SID(1), true])
      expect(y.w.runner.entryOf('trip')?.previous_ids).toEqual(action === 'fresh' ? [SID(1)] : [])
    })
}

it('a fresh start that cannot be written down keeps the conversation, and says so', async () => {
  const x = rig()
  await x.idle()
  const file = join(x.home, 'sdk-workers.json')
  const good = readFileSync(file, 'utf8')
  writeFileSync(file, '{')
  x.control('fresh')
  await x.pass()
  await x.pass()
  expect(x.posts).toEqual([KEPT('the saved sessions file could not be written')])
  writeFileSync(file, good)
  x.wake()
  await x.pass()
  expect(x.starts.at(-1)).toEqual([SID(1), true])
})

// ---- a fresh start with no old conversation ----

// ---- a park over a start that waits ----

const CANCELLED = (what: string, why = 'a session control') =>
  `Talos cancelled this thread's waiting ${what} (${why}). If its session has not started since, send a message to start it.`
const CANCELLED_OWED = (what: string) =>
  `Talos cancelled this thread's waiting ${what} (a session control). A message was already waiting, so its session could still start for that message.`
/** cap-room.ts: a message that waits for a slot says so, once per wait. */
const ROOM =
  'This thread is waiting for room: another thread is still running, and the limit is 1 at a time. Talos keeps trying to start it for up to 2 minutes.'
const WAITING_START = { restart: 'restart', fresh: 'fresh start', resume: 'resume' }

for (const action of STARTS)
  for (const by of ['control', 'governor'] as const)
    it(`a park (${by}) over a held ${action} cancels it and says so once; the next message starts the session`, async () => {
      let others = 0
      const x = rig({ maxLive: () => 1, elsewhere: () => others })
      await ready(x, action)
      others = 1
      x.control(action)
      await x.pass()
      const starts = x.starts.length
      x.control('park', by)
      await x.pass()
      x.control('park', by)
      await x.pass()
      const why = by === 'governor' ? 'plan limits are close' : 'a session control'
      expect(x.posts).toEqual([notUp(action, SLOT), CANCELLED(WAITING_START[action], why)])
      others = 0
      await outlastHold(x)
      expect(x.w.runner.stateOf('trip')).toBe('parked')
      expect(x.starts).toHaveLength(starts)
      // long after: a new hold has its whole wait, not what was left of the cancelled one
      others = 1
      x.wake()
      await x.pass()
      others = 0
      x.clock.advance(30_000)
      await flush()
      expect(x.w.runner.stateOf('trip')).toBe('running')
      expect(x.starts.at(-1)).toEqual(action === 'fresh' ? [SID(2), false] : [SID(1), true])
    })

it('a park over a held restart that a message joined cancels the restart and keeps the message', async () => {
  let others = 0
  const x = rig({ maxLive: () => 1, elsewhere: () => others })
  await x.idle()
  others = 1
  x.control('restart')
  await x.pass()
  x.wake()
  await x.pass()
  x.control('park')
  await x.pass()
  x.control('park')
  await x.pass()
  expect(x.posts).toEqual([notUp('restart', SLOT), ROOM, CANCELLED_OWED('restart')])
  others = 0
  x.clock.advance(30_000)
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('running')
})

// ---- a park during a held start's next try, and on a failed thread ----

const CANCELLED_BOTH = (what: string) =>
  `Talos cancelled this thread's waiting ${what} (a session control). The start for a message that was already waiting was cancelled too. If its session has not started since, send a message to start it.`
const OTHER: WorkerThread = { ...SDK, id: 'other' }

/** `trip` is down (`from`) with `action` held for the slot of `other`; its next try is under way: it waits for `other` to end. */
async function midTry(action: Start, from: 'off' | 'parked' | 'failed', message = false) {
  let max: number | null = null
  let refuse = from === 'failed'
  const x = rig({
    maxLive: () => max,
    interruptNever: true,
    plan: (r) => (refuse && r.thread.id === 'trip' ? { refused: { code: 'start_failed', detail: 'no' } } : goodPlan(r)),
    pieces: { threads: () => [SDK, OTHER] },
  })
  await x.w.runner.restore()
  await x.pass()
  if (from !== 'off') await x.w.runner.notify('trip')
  if (from === 'parked') {
    x.sdk.last().finishTurn()
    await flush()
    const parked = x.w.runner.park('trip', 'owner')
    for (let i = 0; i < 4; i++) {
      await flush()
      x.clock.advance(5_000)
    }
    await parked
  }
  expect(x.w.runner.stateOf('trip')).toBe(from)
  refuse = false
  await x.w.runner.notify('other')
  max = 1
  x.posts.length = 0
  x.control(action)
  await x.pass()
  if (message) {
    x.wake()
    await x.pass()
  }
  x.sdk.last().finishTurn()
  await flush()
  x.posts.length = 0
  x.clock.advance(30_000)
  await flush()
  expect(x.w.runner.stateOf('other')).toBe('stopping')
  expect(x.w.runner.stateOf('trip')).toBe(from)
  return x
}
const tripLines = (posts: string[]) => posts.filter((t) => t.includes('cancelled') || t.includes('parked'))

/** A failed thread with a restart held for a slot. */
async function failedHeld() {
  const o = { others: 0, refuse: false }
  const x = rig({
    maxLive: () => 1,
    elsewhere: () => o.others,
    plan: (r) => (o.refuse ? { refused: { code: 'start_failed', detail: 'no' } } : goodPlan(r)),
  })
  await x.idle()
  o.refuse = true
  x.control('restart')
  await x.pass()
  expect(x.w.runner.stateOf('trip')).toBe('failed')
  o.refuse = false
  o.others = 1
  x.posts.length = 0
  return { x, o }
}

// ---- a start that a park cancelled stays cancelled when the bridge restarts ----

type Rig = ReturnType<typeof rig>
/** The bridge that comes after `x`, on the same home, with nothing to hold a start; long enough for any start to come. */
async function nextBridge(x: Rig) {
  x.w.runner.detach()
  const y = rig({ home: x.home })
  await y.w.runner.restore()
  await y.pass()
  await outlastHold(y)
  return y
}

/** Failed threads that still owe a message, by what waits to start them; `line`: what the park says. */
const OWED_FAILED: Record<string, { line: string; make: () => Promise<Rig> }> = {
  'a held restart that a message joined': {
    line: CANCELLED_BOTH('restart'),
    make: async () => {
      const { x } = await failedHeld()
      x.clock.advance(20_000)
      x.control('restart')
      await x.pass()
      x.wake()
      await x.pass()
      return x
    },
  },
  'a held start for a message only': {
    line: CANCELLED('start'),
    make: async () => {
      const { x } = await failedHeld()
      x.wake()
      await x.pass()
      return x
    },
  },
  'the next try of a message whose plan threw': { line: CANCELLED('start'), make: () => planThrew(0) },
  // nothing waits in this bridge any more, but the next one would start for the message
  'a message whose tries are used up': { line: CANCELLED('start'), make: () => planThrew(9) },
  'the next try of a held restart that a message joined': {
    line: CANCELLED_BOTH('restart'),
    make: () => midTry('restart', 'failed', true),
  },
}
/** A message's start whose plan throws, and `tries` more waits that each end in the same way. */
async function planThrew(tries: number) {
  const x = rig({
    plan: () => {
      throw new Error('no')
    },
  })
  await x.w.runner.restore()
  x.wake()
  await x.pass()
  for (let i = 0; i < tries; i++) {
    x.clock.advance(30 * 60_000)
    await flush()
  }
  return x
}

for (const [name, { line, make }] of Object.entries(OWED_FAILED)) {
  /** The thread after its park. */
  const parked = async () => {
    const x = await make()
    expect(x.w.runner.stateOf('trip')).toBe('failed')
    x.posts.length = 0
    for (let i = 0; i < 2; i++) {
      x.control('park')
      await x.pass()
    }
    expect(tripLines(x.posts)).toEqual([line])
    return x
  }

  it(`a park over ${name} (failed thread) also holds after two bridge restarts; the next message starts it`, async () => {
    const y = await nextBridge(await parked())
    expect(y.w.runner.stateOf('trip')).toBe('failed')
    const z = await nextBridge(y)
    expect(z.w.runner.stateOf('trip')).toBe('failed')
    expect([...y.starts, ...z.starts]).toEqual([])
    z.wake()
    await z.pass()
    expect(z.w.runner.stateOf('trip')).toBe('running')
  })
}

it('a message that a failed thread owes and no park cancelled is still delivered after a bridge restart', async () => {
  const y = await nextBridge(await OWED_FAILED['a held start for a message only']!.make())
  expect(y.w.runner.stateOf('trip')).toBe('running')
})
