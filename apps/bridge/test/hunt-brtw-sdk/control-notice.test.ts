// HUNT: the reader of a thread's control wakes is "the place of record" and "posts a notice in the thread for every control it carries
// out" (packages/protocol/src/wake-decision.ts; the pane reader does it in worker-lifecycle/wake-reader.ts). For an SDK thread the
// reader is sdk-thread/wiring.ts tick(): it posts `decision.notice` only on a refusal and drops it when the control is taken.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerPostOutcome as PostOutcome, WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { APP_AWAY, SEAL_HELD, WAITING } from '../../src/sdk-thread/host-gate.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner, type SdkWiringPieces } from '../../src/sdk-thread/wiring.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'
import { giveSession, peekHandoff } from '../../src/worker-lifecycle/index.ts'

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
  pieces?: Partial<SdkWiringPieces>
  /** The home of an earlier rig: the bridge that comes after it. */
  home?: string
}
function rig(o: Opts = {}) {
  const home = o.home ?? realpathSync(mkdtempSync(join(tmpdir(), 'hunt-brtw-ctl-')))
  if (!o.home) dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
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

it('a restart the owner asked for while a turn runs says it waits for the turn (as a pane thread does)', async () => {
  const x = rig()
  await x.w.runner.restore()
  x.wake()
  await x.w.tick()
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('running')
  x.posts.length = 0
  x.control('restart')
  await x.w.tick()
  await flush()
  expect(x.posts).toEqual(["Talos will restart this thread's session after its current turn (a session control)."])
})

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
const AFTER_TURN = "Talos will restart this thread's session after its current turn (a session control)."
const PARK_AFTER = (why: string) => `Talos will park this thread's session after its current turn (${why}).`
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
/** A thread in the middle of a turn. */
async function running(o: Opts = {}) {
  const x = rig(o)
  await x.w.runner.restore()
  x.wake()
  await x.pass()
  expect(x.w.runner.stateOf('trip')).toBe('running')
  x.posts.length = 0
  return x
}
/** The fake turn reads no inbox, which has a line of its own (unclaimed.ts). */
const controlLines = (posts: string[]) => posts.filter((t) => t.startsWith('Talos '))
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

it('a fresh start of a failed thread, held, then parked, is still fresh after a bridge restart, as its line says', async () => {
  let refuse = false
  let others = 0
  const x = rig({
    maxLive: () => 1,
    elsewhere: () => others,
    plan: (r) => (refuse ? { refused: { code: 'start_failed', detail: 'no' } } : goodPlan(r)),
  })
  await x.idle()
  refuse = true
  x.control('restart')
  await x.pass()
  expect(x.w.runner.stateOf('trip')).toBe('failed')
  refuse = false
  others = 1
  x.posts.length = 0
  x.clock.advance(20_000)
  x.control('fresh')
  await x.pass()
  x.control('park')
  await x.pass()
  expect(x.posts).toEqual([notUp('fresh', SLOT)])
  x.w.runner.detach()
  const y = rig({ home: x.home, pieces: { newSessionId: () => SID(9) } })
  await y.w.runner.restore()
  y.wake()
  await y.pass()
  expect(y.starts).toEqual([[SID(9), false]])
})

it('a fresh start that joins a wait sets the conversation aside in the file at once', async () => {
  let others = 0
  const x = rig({ maxLive: () => 1, elsewhere: () => others })
  await x.idle()
  others = 1
  x.control('restart')
  await x.pass()
  x.clock.advance(20_000)
  x.control('fresh')
  await x.pass()
  expect(x.posts).toEqual([notUp('restart', SLOT), notUp('fresh', SLOT)])
  const saved = JSON.parse(readFileSync(join(x.home, 'sdk-workers.json'), 'utf8')).threads.trip
  expect(saved).toMatchObject({ session_id: null, previous_ids: [SID(1)] })
})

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

it('a fresh start while the terminal session still has the conversation is not made, and says so', async () => {
  let held = false
  const x = rig({ pieces: { paneHolds: () => held } })
  await x.idle()
  await x.w.runner.park('trip', 'owner')
  held = true
  x.control('fresh')
  await x.pass()
  expect(x.posts).toEqual([KEPT('its terminal session had not ended yet')])
  expect(x.w.runner.entryOf('trip')?.session_id).toBe(SID(1))
  held = false
  giveSession(x.home, 'trip', SID(7), true) // what the terminal session leaves is gone on with
  await x.pass()
  expect(x.starts.at(-1)).toEqual([SID(7), true])
})

it('a held fresh start of a thread that leaves the SDK hands over no old conversation', async () => {
  let runtime: 'sdk' | 'cli' = 'sdk'
  let others = 0
  const x = rig({ maxLive: () => 1, elsewhere: () => others, pieces: { threads: () => [{ ...SDK, runtime }] } })
  await x.idle()
  others = 1
  x.control('fresh')
  await x.pass()
  runtime = 'cli'
  await x.pass()
  expect(x.w.runner.owns('trip')).toBe(false)
  expect(peekHandoff(x.home, 'trip')).toBeNull()
  expect(x.posts).toEqual([notUp('fresh', SLOT)])
})

it('a restart after a turn whose start is then held says so', async () => {
  let others = 0
  const x = await running({ maxLive: () => 1, elsewhere: () => others })
  x.control('restart')
  await x.pass()
  others = 1
  x.sdk.last().finishTurn()
  await flush()
  expect(controlLines(x.posts)).toEqual([AFTER_TURN, notUp('restart', SLOT)])
})

it('a restart after a turn that starts says nothing more', async () => {
  const x = await running()
  x.control('restart')
  await x.pass()
  x.clock.advance(20_000)
  x.control('restart') // asked again in the same turn: the same wait
  await x.pass()
  x.sdk.last().finishTurn()
  await flush()
  expect(x.starts).toHaveLength(2)
  expect(controlLines(x.posts)).toEqual([AFTER_TURN])
})

it('a park of a parked or never started thread, and a resume of a live one, say nothing', async () => {
  const x = rig()
  await x.w.runner.restore()
  x.control('park')
  await x.pass()
  expect(x.posts).toEqual([])
  await x.idle()
  x.control('resume')
  await x.pass()
  expect(x.posts).toEqual([])
  x.control('park')
  await x.pass()
  x.control('park')
  await x.pass()
  expect(x.posts).toEqual([DONE.park])
})

for (const [first, then, why] of [
  ['governor', 'governor', 'plan limits are close'],
  ['governor', 'control', 'plan limits are close'],
  ['control', 'governor', 'a session control'],
] as const)
  it(`a park (${first}) during a turn says it waits for the turn; one (${then}) that joins it says nothing`, async () => {
    const x = await running()
    x.control('park', first)
    await x.pass()
    for (let i = 0; i < 3; i++) {
      x.clock.advance(30_000)
      x.control('park', then)
      await x.pass()
    }
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.posts).toEqual([PARK_AFTER(why)])
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('parked')
  })

it('a park that cannot take over a waiting restart is not said', async () => {
  const x = await running()
  x.control('restart')
  await x.pass()
  x.control('park')
  await x.pass()
  expect(x.posts).toEqual([AFTER_TURN])
})

it('a notice the relay refused is tried again', async () => {
  let failed = false
  const x = rig({
    post: (text) => {
      if (failed || text !== DONE.park) return 'sent'
      failed = true
      return 'failed'
    },
  })
  await x.idle()
  x.control('park')
  await x.pass()
  x.clock.advance(5_000)
  await x.pass()
  await x.pass()
  expect(x.posts).toEqual([DONE.park, DONE.park])
})

/** Everything but a slot that holds a start: how the host shows it, and what the thread is told (never the detail: it can hold a path). */
const HOLDS: Array<[name: string, on: (held: () => boolean) => Partial<SdkWiringPieces>, why: string]> = [
  [
    'a broken seal',
    (held) => ({ sealOk: () => !held(), sealWhy: () => `${SEAL_HELD} (the app says: /secret/path)` }),
    'the Talos app\u2019s safety check had not passed. Open the app to see why',
  ],
  [
    'a closed Talos app',
    (held) => ({ sealOk: () => !held(), sealWhy: () => APP_AWAY }),
    'the Talos app was not open. Open it',
  ],
  [
    'a sandbox in the making',
    (held) => ({ startGate: () => (held() ? { why: `${WAITING} (/secret/path)`, retryMs: 2_000 } : null) }),
    'the Talos app had not prepared this folder\u2019s sandbox yet',
  ],
  [
    'a reason this list does not know',
    (held) => ({ startGate: () => (held() ? { why: 'x /secret/path' } : null) }),
    'the session could not start',
  ],
  [
    'no login environment',
    (held) => ({ loginEnv: () => (held() ? null : { PATH: '/usr/bin', HOME: '/home/alex' }) }),
    'Talos had not read the login environment yet',
  ],
  ['the pane engine', (held) => ({ paneHolds: held }), 'its terminal session had not ended yet'],
]
for (const [name, on, why] of HOLDS)
  for (const action of STARTS)
    it(`a ${action} held by ${name} says what held it, never a session slot`, async () => {
      let held = false
      const x = rig({ pieces: on(() => held) })
      await ready(x, action)
      held = true
      x.control(action)
      await x.pass()
      await x.pass()
      expect(x.posts).toEqual([action === 'fresh' && name === 'the pane engine' ? KEPT(why) : notUp(action, why)])
    })

// Close to the plan limit Talos parks every thread at once: one push and one unread mark per thread would be a burst on the phone.
it('a park Talos makes by itself at the plan limit is said without a push or an unread count; a tap’s park keeps both', async () => {
  const idle = rig()
  await idle.idle()
  idle.control('park', 'governor')
  await idle.pass()
  const said = "Talos parked this thread's session (plan limits are close)."
  expect([idle.posts, idle.quiet]).toEqual([[said], [said]])

  const busy = await running()
  busy.control('park', 'governor')
  await busy.pass()
  const waits = PARK_AFTER('plan limits are close')
  expect([controlLines(busy.posts), busy.quiet]).toEqual([[waits], [waits]])

  const tap = rig()
  await tap.idle()
  tap.control('park')
  await tap.pass()
  expect([tap.posts, tap.quiet]).toEqual([[DONE.park], []])
})

it('a quiet line the relay refused is still quiet when it is posted again', async () => {
  let outcome: PostOutcome = 'failed'
  const x = rig({ post: () => outcome })
  await x.idle()
  x.control('park', 'governor')
  await x.pass()
  outcome = 'sent'
  x.clock.advance(5_000)
  await x.pass()
  expect(x.posts).toHaveLength(2)
  expect(x.quiet).toHaveLength(2)
})
