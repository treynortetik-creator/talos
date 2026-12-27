// When a background job of a thread's session ends, Claude starts a turn by itself to react to it. That turn's result (its origin is a
// task notification, and it names no message of ours) is not the end of the turn of an owner message sent meanwhile: the CLI runs that
// message next. Taking it for the end told the owner the message was not picked up, and a waiting restart then ended the session with
// the message still unread in it. Real runner as the supervisor builds it (wiring.ts), the fake SDK query and a clock moved by hand.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { REQUEST_SILENCE_MS } from '../../src/sdk-thread/request-watch.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const }
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

/** A thread whose first turn is over: its session is idle, with a background job running. */
async function rig() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-bgresult-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  const posts: string[] = []
  const w = createSdkRunner({
    home,
    threads: () => [SDK],
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sealOk: () => true,
    sessionSaved: () => true,
    newSessionId: () => SESSION,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => undefined,
    post: async (_t, text) => {
      posts.push(text)
      return 'sent'
    },
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SESSION, ...m } as never)
    await flush()
  }
  const calls = (name: string, id: string) =>
    say({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input: {} }] } })
  /** The turn that runs opens the inbox, as a pointer asks, and ends. */
  const answers = async (id: string) => {
    await calls('mcp__talos-app__read_inbound', id)
    sdk.last().finishTurn()
    await flush()
  }
  /** The end of the turn Claude started by itself: its origin is the task notification, and it names no message of ours. */
  const jobTurnEnds = (more: Record<string, unknown> = {}) =>
    say({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'The build finished.',
      num_turns: 1,
      uuid: 'bbbbbbbb-0000-4000-8000-000000000001',
      origin: { kind: 'task-notification' },
      ...more,
    })
  const state = () => w.runner.stateOf('trip')
  const pointers = (n = sdk.children.length - 1) =>
    (sdk.children[n]?.inputs ?? []).filter(
      (m) => (m as { message: { content: string } }).message.content === WORKER_POINTER_TEXT,
    ).length
  await w.runner.restore()
  await w.runner.notify('trip')
  await flush()
  await answers('r1')
  expect(state()).toBe('idle')
  posts.length = 0
  return { clock, sdk, w, posts, say, calls, answers, jobTurnEnds, state, pointers }
}

describe('the result of a turn a background job started', () => {
  it('does not end the turn of a message sent meanwhile, and the owner is not told it was missed', async () => {
    const x = await rig()
    // the job ended and Claude has begun to react, but nothing of that turn has reached the runner yet: it still looks idle
    await x.w.runner.notify('trip')
    await flush()
    const turn = x.w.runner.entryOf('trip')?.turn_started_at
    await x.calls('Read', 'j1')
    await x.jobTurnEnds()
    expect(x.posts).toEqual([])
    expect(x.state()).toBe('running')
    expect(x.w.runner.entryOf('trip')?.turn_started_at).toBe(turn)
    await x.answers('r2')
    expect(x.state()).toBe('idle')
    expect(x.posts).toEqual([])
    expect(x.pointers()).toBe(2)
  })

  it('does not let a waiting restart end the session before the message was read', async () => {
    const x = await rig()
    await x.w.runner.notify('trip')
    await flush()
    expect(await x.w.runner.requestRestart('trip', false)).toBe('held') // waits for the turn to end
    await x.jobTurnEnds()
    x.clock.advance(0)
    await flush()
    // the message is still in the first session's queue: ending it now loses the message
    expect(x.sdk.children).toHaveLength(1)
    expect(x.sdk.last().closed).toBe(false)
    await x.answers('r2')
    x.clock.advance(0)
    await flush()
    expect(x.sdk.children[0]?.closed).toBe(true)
  })

  it('sends a message that came during the job’s own turn once: it is the turn the CLI runs next', async () => {
    const x = await rig()
    await x.calls('Read', 'j1') // seen this time: the idle session is in a turn of its own
    expect(x.state()).toBe('running')
    await x.w.runner.notify('trip') // steered into it, and not taken in
    await flush()
    await x.jobTurnEnds()
    expect(x.pointers()).toBe(2) // the first turn's and this one
    expect(x.state()).toBe('running')
    // a second job ends first: its turn is not the message's either
    await x.calls('Read', 'j2')
    await x.jobTurnEnds({ uuid: 'bbbbbbbb-0000-4000-8000-000000000002' })
    expect(x.state()).toBe('running')
    expect(x.w.runner.owedIds()).toEqual([])
    const steer = (x.sdk.last().inputs.at(-1) as { uuid: string }).uuid
    await x.calls('mcp__talos-app__read_inbound', 's1')
    await x.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, user_message_uuids: [steer] })
    expect(x.state()).toBe('idle')
    expect(x.pointers()).toBe(2)
    expect(x.posts).toEqual([])
  })
})

// A turn that is cut gets no result, so nothing of it may reach the session that comes next: that one starts idle, and a turn Claude
// begins there by itself is its own. Every way a session ends in the middle of a turn, for each point the turn had reached.
describe('after a session ended in the middle of a turn, the next session’s own job turn', () => {
  type X = Awaited<ReturnType<typeof rig>>
  const turnOf = (x: X) => x.w.runner.entryOf('trip')?.turn_started_at ?? ''
  const settle = async (x: X) => {
    x.clock.advance(0)
    await flush()
  }
  const ends: Array<[string, (x: X) => Promise<void>]> = [
    [
      'a crash',
      async (x) => {
        x.sdk.last().exit(1)
        await flush()
      },
    ],
    [
      'a stream that just ends',
      async (x) => {
        x.sdk.last().exit(0)
        await flush()
      },
    ],
    [
      'the owner’s stop of the thread',
      async (x) => {
        await x.w.runner.stop('trip')
      },
    ],
    [
      'a restart at once',
      async (x) => {
        await x.w.runner.restart('trip', false)
      },
    ],
    [
      'an owner’s Stop, then a crash before its result',
      async (x) => {
        await x.w.runner.interrupt('trip', turnOf(x))
        x.sdk.last().exit(1)
        await flush()
      },
    ],
  ]
  const reached: Array<[string, (x: X) => Promise<void>]> = [
    ['the inbox was read', (x) => x.calls('mcp__talos-app__read_inbound', 'c1')],
    ['only another tool was called', (x) => x.calls('Read', 'c1')],
    [
      'a job’s result had left it open',
      async (x) => {
        await x.jobTurnEnds()
        await x.calls('mcp__talos-app__read_inbound', 'c1')
      },
    ],
    [
      'it is a held steer’s own turn',
      async (x) => {
        const first = (x.sdk.last().inputs.at(-1) as { uuid: string }).uuid
        await x.calls('mcp__talos-app__read_inbound', 'c0')
        await x.w.runner.notify('trip')
        await flush()
        await x.say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, user_message_uuids: [first] })
        expect(x.state()).toBe('running') // held
        await x.calls('mcp__talos-app__read_inbound', 'c1')
      },
    ],
  ]
  for (const [i, [how, end]] of ends.entries())
    for (const [where, reach] of i === 0 ? reached : reached.slice(0, 1))
      it(`ends as its own: ${how}, when ${where}`, async () => {
        const x = await rig()
        await x.w.runner.notify('trip')
        await flush()
        await reach(x)
        await end(x)
        await settle(x)
        if (x.sdk.children.length === 1) await x.w.runner.requestRestart('trip', false)
        await settle(x)
        expect(x.sdk.children).toHaveLength(2)
        // a crash that cut only a look: the thread goes on with that by itself first
        expect(x.state()).toBe(where.startsWith('only another') ? 'running' : 'idle')
        if (x.state() === 'running') x.sdk.last().finishTurn()
        await flush()
        expect(x.state()).toBe('idle')
        expect(x.pointers()).toBe(0) // nothing was asked of this session
        x.posts.length = 0
        await x.calls('Read', 'j1')
        expect(x.state()).toBe('running')
        await x.jobTurnEnds({ uuid: 'bbbbbbbb-0000-4000-8000-000000000009' })
        expect(x.state()).toBe('idle')
        expect(x.posts).toEqual([])
        x.clock.advance(REQUEST_SILENCE_MS)
        await flush()
        expect(x.sdk.last().interrupts).toBe(0)
        expect(x.posts).toEqual([])
      })
})
