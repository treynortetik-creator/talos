// The request watch (issue 1661, src/sdk-thread/request-watch.ts): a turn whose Claude request has no answer, or keeps being retried,
// for 10 minutes is ended like an owner's Stop, and the owner is told. Real runner as the supervisor builds it (wiring.ts), the fake SDK
// query, a temp home and a clock moved by hand. A long jump is `set` then `advance(0)`: `set` alone fires nothing, and a fake advance is
// never scaled against this deadline.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { OWNER_STOP_LINE, ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { REQUEST_SILENCE_MS, requestSignal, retrySignal } from '../../src/sdk-thread/request-watch.ts'
import { requestSilenceLine, SDK_STOP_LINE } from '../../src/sdk-thread/stop-reason.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeControl } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const sv of servers.splice(0)) sv.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const }
const LINE = requestSilenceLine(SDK.name || SDK.id)
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

async function rig(o: Parameters<typeof fakeSdkQuery>[0] = {}, withHub = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-reqwatch-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery(o)
  let hubSock: string | undefined
  if (withHub) {
    // a hub that only listens: an owner card opened on the thread stays open, which is all these tests need
    const sockDir = realpathSync(mkdtempSync(join(tmpdir(), 'tk-rw-sock-')))
    dirs.push(sockDir)
    hubSock = join(sockDir, 'hub.sock')
    const server = createServer((c) => c.on('error', () => undefined))
    servers.push(server)
    await new Promise<void>((r) => server.listen(hubSock, r))
  }
  const posts: Array<[string, string]> = []
  const audits: Array<[string, Record<string, string>]> = []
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
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sealOk: () => true,
    sessionSaved: () => true,
    newSessionId: () => SESSION,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: (e, f) => {
      audits.push([e, f as Record<string, string>])
    },
    post: async (t, text) => {
      posts.push([t, text])
      return 'sent'
    },
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
    ...(hubSock ? { hubSock } : {}),
  })
  await w.runner.restore()
  await w.runner.notify('trip') // a pointer wake starts the session and its turn begins
  await flush()
  const turn = () => w.runner.entryOf('trip')?.turn_started_at ?? ''
  const stop = () =>
    writeControl(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: clock.iso(),
      reason: 'control',
      action: 'command',
      text: ownerStopWake(turn()),
      by: 'owner',
    })
  /** Time passes with nothing said: `set` to the instant, then every timer due by then fires once. */
  const pass = async (ms: number) => {
    clock.set(clock.now() + ms)
    clock.advance(0)
    await flush()
  }
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SESSION, ...m } as never)
    await flush()
  }
  const requesting = () => say({ type: 'system', subtype: 'status', status: 'requesting', uuid: 'u1' })
  const retry = (attempt = 1, extra: Record<string, unknown> = {}) =>
    say({
      type: 'system',
      subtype: 'api_retry',
      attempt,
      max_retries: 10,
      retry_delay_ms: 500,
      error_status: 503,
      error: 'server_error',
      uuid: `r${attempt}`,
      ...extra,
    })
  const fired = () => audits.filter(([e]) => e === 'sdk_request_unanswered')
  const lines = () => posts.filter(([, t]) => t === LINE)
  return { home, clock, sdk, w, posts, audits, stop, turn, pass, say, requesting, retry, fired, lines }
}
const FULL = REQUEST_SILENCE_MS

describe('10 minutes without an answer', () => {
  it('ends the turn once: one interrupt, one line, the session idle, nothing else said', async () => {
    const x = await rig()
    x.posts.length = 0
    await x.pass(FULL - 1)
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.posts).toEqual([])
    await x.pass(1)
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.posts).toEqual([['trip', LINE]]) // no sdkStopLine, no unclaimed line, no late-stop line
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    expect(x.fired()).toEqual([
      [
        'sdk_request_unanswered',
        expect.objectContaining({ thread: 'trip', why: 'unanswered', attempts: '0', status: 'none' }),
      ],
    ])
    await x.pass(2 * FULL)
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.lines()).toHaveLength(1)
  })

  it('is armed by the status requesting alone', async () => {
    const x = await rig()
    x.sdk.last().finishTurn()
    await x.pass(1)
    x.posts.length = 0
    await x.w.runner.notify('trip') // the next turn
    await flush()
    await x.say({ type: 'assistant', message: { role: 'assistant', content: [] } }) // answered: nothing armed
    await x.pass(FULL)
    expect(x.lines()).toHaveLength(0)
    await x.requesting()
    await x.pass(FULL - 1)
    expect(x.lines()).toHaveLength(0)
    await x.pass(1)
    expect(x.lines()).toHaveLength(1)
    expect(x.sdk.last().interrupts).toBe(1)
  })
})

describe('an api_retry restarts the wait with a whole new 10 minutes (the delay is not added)', () => {
  it('a retry at minute 9 moves the end to 10 minutes after it, and a second retry moves it again', async () => {
    const x = await rig()
    await x.pass(9 * 60_000)
    await x.retry(1)
    await x.pass(FULL - 1_000)
    expect(x.lines()).toHaveLength(0) // the first deadline (minute 10) passed with nothing
    await x.retry(2, { retry_delay_ms: 30_000, error_status: null, error: 'unknown' })
    await x.pass(FULL - 1)
    expect(x.lines()).toHaveLength(0)
    expect(x.sdk.last().interrupts).toBe(0)
    await x.pass(1)
    expect(x.lines()).toHaveLength(1)
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.fired()).toEqual([
      [
        'sdk_request_unanswered',
        expect.objectContaining({ thread: 'trip', why: 'retrying', attempts: '2', status: 'none' }),
      ],
    ])
  })

  it('a retry that comes after the stop is sent does not bring the turn back or say anything more', async () => {
    const x = await rig({ interruptEndsTurn: false })
    await x.pass(FULL)
    expect(x.sdk.last().interrupts).toBe(1)
    await x.retry(3)
    await x.pass(3 * FULL)
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.lines()).toHaveLength(1)
  })
})

describe('what clears the wait', () => {
  it('a result at 9:59 leaves no late fire, and the wait is not a pending timer any more', async () => {
    const x = await rig()
    const before = x.clock.pending
    await x.pass(FULL - 1)
    x.sdk.last().finishTurn()
    await flush()
    expect(x.clock.pending).toBe(before) // the watch's timer went, the idle park's came
    x.posts.length = 0
    await x.pass(2 * FULL)
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.lines()).toHaveLength(0)
    expect(x.fired()).toHaveLength(0)
    expect(x.posts.every(([, t]) => t !== SDK_STOP_LINE.rate('trip'))).toBe(true)
  })

  it('a streamed event or an assistant frame clears it; a subagent frame and init do not', async () => {
    const x = await rig()
    await x.pass(9 * 60_000)
    await x.say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
    await x.pass(2 * FULL)
    expect(x.lines()).toHaveLength(0)
    const y = await rig()
    await y.pass(9 * 60_000)
    await y.say({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { role: 'assistant', content: [] } })
    await y.say({ type: 'system', subtype: 'init', slash_commands: [] })
    await y.say({ type: 'system', subtype: 'task_progress', task_id: 't1' })
    await y.pass(60_000)
    expect(y.lines()).toHaveLength(1)
  })

  it('a status other than requesting clears it, and a top-level task start does too', async () => {
    const x = await rig()
    await x.say({ type: 'system', subtype: 'status', status: 'compacting', uuid: 'c1' })
    await x.pass(2 * FULL)
    expect(x.lines()).toHaveLength(0)
    const y = await rig()
    await y.say({ type: 'system', subtype: 'task_started', spawn_depth: 1, task_id: 't1' })
    await y.pass(2 * FULL)
    expect(y.lines()).toHaveLength(0)
    const z = await rig()
    await z.say({ type: 'system', subtype: 'task_started', spawn_depth: 2, task_id: 't1' })
    await z.pass(FULL)
    expect(z.lines()).toHaveLength(1)
  })
})

describe('the owner stops the turn, or the session goes', () => {
  it('Stop at 9:59, interrupt not yet answered: the watch adds no second line or interrupt', async () => {
    const x = await rig({ interruptNever: true })
    await x.pass(FULL - 1)
    x.posts.length = 0
    x.stop()
    const ticking = x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.clock.pending).toBeGreaterThan(0)
    await x.pass(1) // the old deadline
    expect(x.lines()).toHaveLength(0)
    expect(x.sdk.last().interrupts).toBe(1)
    await x.pass(5_000) // the interrupt wait runs out: the session is closed
    await ticking
    expect(x.posts).toEqual([['trip', OWNER_STOP_LINE]])
    expect(x.fired()).toHaveLength(0)
  })

  it('stop() and detach() leave no timer of the watch', async () => {
    const x = await rig()
    const before = x.clock.pending
    expect(before).toBeGreaterThan(0)
    x.w.runner.detach()
    expect(x.clock.pending).toBe(0)
    const y = await rig()
    await y.w.runner.stop('trip')
    expect(y.clock.pending).toBe(0)
    expect(y.lines()).toHaveLength(0)
  })

  it('a child that exits before the deadline leaves no timer and no late line', async () => {
    const x = await rig()
    x.sdk.last().exit(1)
    await flush()
    const beforeJump = x.lines().length
    await x.pass(3 * FULL)
    expect(x.lines()).toHaveLength(beforeJump)
    expect(x.fired()).toHaveLength(0)
  })

  it('the next turn arms fresh: the first turn’s time is not carried over', async () => {
    const x = await rig()
    await x.pass(9 * 60_000)
    x.sdk.last().finishTurn()
    await flush()
    await x.w.runner.notify('trip')
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('running')
    await x.pass(2 * 60_000) // 11 minutes since the first turn began, 2 since the second
    expect(x.lines()).toHaveLength(0)
    await x.pass(FULL - 2 * 60_000)
    expect(x.lines()).toHaveLength(1)
  })
})

describe('a CLI that ignores the interrupt', () => {
  it('is closed after the interrupt wait and parked as the owner’s, and not started again', async () => {
    const x = await rig({ interruptNever: true })
    await x.pass(FULL)
    expect(x.sdk.last().interrupts).toBe(1)
    await x.pass(5_000)
    await x.pass(1)
    expect(x.sdk.last().closed).toBe(true)
    expect(x.w.runner.stateOf('trip')).toBe('parked')
    expect(x.w.runner.entryOf('trip')?.stopped_why).toBe('owner')
    await x.pass(10 * 60_000)
    expect(x.sdk.children).toHaveLength(1)
    expect(x.lines()).toHaveLength(1)
  })

  it('a steer that was pending is delivered once by the next start, and that start is not repeated when it is silent too', async () => {
    const x = await rig({ interruptNever: true })
    await x.w.runner.notify('trip') // a message during the turn: the pointer goes in as a steer
    await flush()
    await x.pass(FULL)
    await x.pass(5_000) // the interrupt wait runs out: the child is closed and the session parked
    await x.pass(1)
    expect(x.sdk.children).toHaveLength(2) // the owed message is delivered by the next start
    const pointers = (c: { inputs: unknown[] }) =>
      (c.inputs as Array<{ message: { content: string } }>).map((m) => m.message.content)
    expect(pointers(x.sdk.last())).toEqual([WORKER_POINTER_TEXT]) // once
    expect(x.w.runner.stateOf('trip')).toBe('running')
    // that turn gets no answer either: it ends, and nothing is owed, so no third start
    await x.pass(FULL)
    await x.pass(5_000)
    await x.pass(1)
    await x.pass(10 * 60_000)
    expect(x.sdk.children).toHaveLength(2)
    expect(x.w.runner.stateOf('trip')).toBe('parked')
    expect(x.lines()).toHaveLength(2)
  })
})

describe('which frame means what', () => {
  const sys = (subtype: string, o: Record<string, unknown> = {}) => ({ type: 'system', subtype, ...o })
  it('the unanswered wait: armed by requesting, cleared by any top-level frame but task bookkeeping and init', () => {
    expect(requestSignal(sys('status', { status: 'requesting' }))).toBe('arm')
    expect(requestSignal(sys('status', { status: 'compacting' }))).toBe('clear')
    expect(requestSignal(sys('status', { status: null }))).toBe('clear')
    for (const type of ['stream_event', 'assistant', 'user', 'result', 'tool_progress', 'rate_limit_event'])
      expect(requestSignal({ type })).toBe('clear')
    for (const sub of ['api_retry', 'hook_started', 'hook_progress', 'hook_response', 'session_state_changed'])
      expect(requestSignal(sys(sub))).toBe('clear')
    expect(requestSignal({ type: 'something_new' })).toBe('clear')
    expect(requestSignal(sys('init'))).toBeNull() // armed before the CLI says init, so init is not an answer
    expect(requestSignal(sys('task_progress'))).toBeNull()
    expect(requestSignal(sys('task_updated'))).toBeNull()
    expect(requestSignal(sys('task_started', { spawn_depth: 3 }))).toBeNull()
    expect(requestSignal(sys('task_started', { spawn_depth: 1 }))).toBe('clear')
    expect(requestSignal(sys('task_started'))).toBe('clear') // no depth: the root's own, as T3 reads it
    expect(requestSignal({ type: 'assistant', parent_tool_use_id: 'toolu_1' })).toBeNull()
  })
  it('the retry wait: armed by api_retry from anyone, cleared only when Claude starts answering', () => {
    expect(retrySignal(sys('api_retry'))).toBe('retry')
    expect(retrySignal(sys('api_retry', { parent_tool_use_id: 'toolu_1' }))).toBe('retry')
    const start = { type: 'stream_event', event: { type: 'message_start' } }
    expect(retrySignal(start)).toBe('clear')
    expect(retrySignal({ ...start, parent_tool_use_id: 'toolu_1' })).toBe('clear')
    expect(retrySignal({ type: 'stream_event', event: { type: 'content_block_delta' } })).toBeNull()
    const said = (model: string, parent: string | null = null) => ({
      type: 'assistant',
      parent_tool_use_id: parent,
      message: { model, content: [] },
    })
    expect(retrySignal(said('claude-sonnet'))).toBe('clear')
    expect(retrySignal(said('claude-sonnet', 'toolu_1'))).toBe('clear')
    expect(retrySignal(said('<synthetic>'))).toBeNull()
    expect(retrySignal({ type: 'result' })).toBe('clear')
    for (const m of [
      { type: 'rate_limit_event' },
      { type: 'tool_progress' },
      { type: 'user' },
      sys('status', { status: null }),
    ])
      expect(retrySignal(m)).toBeNull()
  })
})

describe('the retry wait is its own wait (issue 1661, T3 5dea97de4)', () => {
  const answered = (x: Awaited<ReturnType<typeof rig>>) =>
    x.say({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet', content: [] } })
  it('a subagent’s retry, then its own streamed answers for 30 minutes, never ends the turn', async () => {
    const x = await rig()
    await answered(x) // the root has been answered: only the retry is in question
    await x.retry(1, { parent_tool_use_id: 'toolu_1' })
    for (let i = 0; i < 6; i++) {
      await x.pass(5 * 60_000 - 1_000)
      await x.say({ type: 'stream_event', parent_tool_use_id: 'toolu_1', event: { type: 'message_start' } })
    }
    expect(x.fired()).toHaveLength(0)
    expect(x.lines()).toHaveLength(0)
  })
  it('a retry that nothing answers, with the root between tools, ends the turn 10 minutes after it (a subagent’s too)', async () => {
    const x = await rig()
    await answered(x)
    await x.retry(1, { parent_tool_use_id: 'toolu_1' })
    await x.pass(FULL - 1)
    expect(x.lines()).toHaveLength(0)
    await x.pass(1)
    expect(x.lines()).toHaveLength(1)
  })
  it('a root-level retry storm with no tool open fires 10 minutes after the latest retry', async () => {
    const x = await rig()
    for (let i = 1; i <= 5; i++) {
      await x.retry(i)
      await x.pass(FULL - 60_000)
    }
    expect(x.lines()).toHaveLength(0)
    await x.pass(60_000)
    expect(x.lines()).toHaveLength(1)
    expect(x.fired()[0]?.[1]).toMatchObject({ why: 'retrying', attempts: '5' })
  })
  it.each([
    ['rate_limit_event', { type: 'rate_limit_event' }],
    ['tool_progress', { type: 'tool_progress', tool_use_id: 't1' }],
    ['user', { type: 'user', message: { role: 'user', content: [] } }],
    ['a status that is not requesting', { type: 'system', subtype: 'status', status: 'compacting' }],
    [
      'a synthetic assistant frame',
      { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [] } },
    ],
  ])('%s after a retry does not end the retry wait: it runs out 10 minutes after the retry', async (_n, frame) => {
    const x = await rig()
    await x.retry(1)
    await x.pass(5 * 60_000)
    await x.say(frame)
    await x.pass(FULL - 5 * 60_000 - 1)
    expect(x.lines()).toHaveLength(0)
    await x.pass(1)
    expect(x.lines()).toHaveLength(1)
    expect(x.fired()[0]?.[1]).toMatchObject({ why: 'retrying' })
  })
  it.each([
    ['a streamed message start', { type: 'stream_event', event: { type: 'message_start' } }],
    ['an assistant frame', { type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet', content: [] } }],
  ])('%s ends the retry wait', async (_n, frame) => {
    const x = await rig()
    await x.retry(1)
    await x.pass(5 * 60_000)
    await x.say(frame)
    await x.pass(3 * FULL)
    expect(x.lines()).toHaveLength(0)
  })
})

describe('a hook that runs before the request (T3: a top-level frame is life)', () => {
  it('hook frames with heartbeats under 10 minutes each keep an 11-minute start alive', async () => {
    const x = await rig()
    await x.pass(60_000)
    await x.say({ type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_event: 'UserPromptSubmit' })
    for (let i = 0; i < 2; i++) {
      await x.pass(5 * 60_000 + 30_000)
      await x.say({ type: 'system', subtype: 'hook_progress', hook_id: 'h1' })
    }
    expect(x.fired()).toHaveLength(0)
    expect(x.lines()).toHaveLength(0)
  })
  it('a single hook that is silent for 11 minutes after it started is not ended either: its start already cleared the wait', async () => {
    const x = await rig()
    await x.pass(60_000)
    await x.say({ type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_event: 'UserPromptSubmit' })
    await x.pass(11 * 60_000)
    expect(x.fired()).toHaveLength(0)
    await x.requesting() // the request that follows the hook is watched again
    await x.pass(FULL)
    expect(x.lines()).toHaveLength(1)
  })
})

describe('a message that came during the hung turn is never erased (issue 1661)', () => {
  /** A message A went in as a steer, B came after it, and the CLI took A (naming its uuid): B is owed, the turn still hangs. */
  async function owedB(o: Parameters<typeof fakeSdkQuery>[0] = {}) {
    const x = await rig(o)
    await x.w.runner.notify('trip') // A: a steer into the turn
    await x.w.runner.notify('trip') // B: noted behind it
    await flush()
    const steerUuid = (x.sdk.last().inputs[1] as { uuid?: string }).uuid
    expect(typeof steerUuid).toBe('string')
    await x.say({
      type: 'assistant',
      user_message_uuids: [steerUuid],
      message: { role: 'assistant', model: 'm', content: [] },
    })
    await x.requesting() // its next request hangs
    return x
  }
  it('the steer echo path: B is pointed exactly once after the fire', async () => {
    const x = await owedB()
    const before = x.sdk.last().inputs.length
    await x.pass(FULL)
    expect(x.lines()).toHaveLength(1)
    await flush()
    expect(x.sdk.children).toHaveLength(1)
    expect(x.sdk.last().inputs.length - before).toBe(1) // B's pointer, once
    expect(x.w.runner.stateOf('trip')).toBe('running')
  })
  it('an owed message and a CLI that ignores the interrupt: one restart delivers it', async () => {
    const x = await owedB({ interruptNever: true })
    await x.pass(FULL)
    await x.pass(5_000)
    await x.pass(1)
    expect(x.sdk.children).toHaveLength(2)
    const pointers = (x.sdk.last().inputs as Array<{ message: { content: string } }>).map((m) => m.message.content)
    expect(pointers).toEqual([WORKER_POINTER_TEXT])
  })
})

describe('a subagent that ran out of retries while the root waits on a tool or an owner card (R2-1)', () => {
  const rootTool = (id: string) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      model: 'claude-sonnet',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1800' } }],
    },
  })
  const rootResult = (id: string) => ({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
  })
  it('a 30-minute root Bash tool is not cut by a subagent’s retry that ran out; the result arrives and the turn goes on', async () => {
    const x = await rig()
    await x.say(rootTool('toolu_b'))
    await x.retry(1, { parent_tool_use_id: 'toolu_a' })
    await x.say({
      type: 'assistant',
      parent_tool_use_id: 'toolu_a',
      message: { role: 'assistant', model: '<synthetic>', content: [] },
    }) // the subagent gave up
    for (let i = 0; i < 6; i++) await x.pass(5 * 60_000)
    expect(x.fired()).toHaveLength(0)
    expect(x.lines()).toHaveLength(0)
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('running')
    await x.say(rootResult('toolu_b'))
    await x.pass(3 * FULL) // the dropped wait does not come back with the tool's close
    expect(x.lines()).toHaveLength(0)
    await x.say({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet', content: [] } })
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    expect(x.sdk.last().interrupts).toBe(0)
  })
  it('an open owner card is not withdrawn by it, even when no tool_use was seen', async () => {
    const x = await rig({}, true)
    await x.say({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet',
        content: [],
      },
    })
    const question = {
      questions: [
        {
          question: 'Which colour?',
          header: 'Colour',
          multiSelect: false,
          options: [
            { label: 'Red', description: 'warm' },
            { label: 'Blue', description: 'cool' },
          ],
        },
      ],
    }
    const answer = x.sdk
      .last()
      .canUseTool?.('AskUserQuestion', question, { signal: new AbortController().signal, toolUseID: 'toolu_c' })
    for (let i = 0; i < 200 && (x.w.runner.asksOf('trip')?.pending().length ?? 0) === 0; i++)
      await new Promise((r) => setTimeout(r, 5))
    const asks = x.w.runner.asksOf('trip')
    expect(asks?.pending().length).toBe(1)
    await x.retry(1, { parent_tool_use_id: 'toolu_a' })
    await x.pass(3 * FULL)
    expect(x.fired()).toHaveLength(0)
    expect(asks?.pending().length).toBe(1) // not withdrawn
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.sdk.last().interrupts).toBe(0)
    void answer
  })
  it('a tool call that never got a result (a failed stream) stops blocking once the root starts its next message', async () => {
    const x = await rig()
    await x.say(rootTool('toolu_lost')) // no result will ever come for it
    await x.say({ type: 'stream_event', event: { type: 'message_start' } }) // the root's next request is answering
    for (let i = 1; i <= 4; i++) {
      await x.retry(i)
      await x.pass(FULL - 60_000)
    }
    expect(x.lines()).toHaveLength(0)
    await x.pass(60_000)
    expect(x.lines()).toHaveLength(1)
    expect(x.fired()[0]?.[1]).toMatchObject({ why: 'retrying', attempts: '4' })
  })
  it('the same when the next root message arrives as an assistant frame with a new message id', async () => {
    const x = await rig()
    const said = (id: string, content: unknown[]) => ({
      type: 'assistant',
      message: { id, role: 'assistant', model: 'claude-sonnet', content },
    })
    await x.say(said('msg_1', [{ type: 'tool_use', id: 'toolu_lost', name: 'Bash', input: {} }]))
    await x.say(said('msg_1', [{ type: 'text', text: 'more of the same message' }])) // same message: the tool is still open
    await x.retry(1, { parent_tool_use_id: 'toolu_a' })
    await x.pass(FULL)
    expect(x.lines()).toHaveLength(0) // the tool is open
    await x.say(said('msg_2', [{ type: 'text', text: 'the tools failed' }]))
    await x.retry(2)
    await x.pass(FULL)
    expect(x.lines()).toHaveLength(1)
  })
  it('a subagent’s message start does not clear the open tools', async () => {
    const x = await rig()
    await x.say(rootTool('toolu_b'))
    await x.say({ type: 'stream_event', parent_tool_use_id: 'toolu_a', event: { type: 'message_start' } })
    await x.retry(1, { parent_tool_use_id: 'toolu_a' })
    await x.pass(3 * FULL)
    expect(x.lines()).toHaveLength(0)
  })
  it('a root retry fires again once the tool has closed and the request is retried', async () => {
    const x = await rig()
    await x.say(rootTool('toolu_b'))
    await x.say(rootResult('toolu_b'))
    await x.retry(1)
    await x.pass(FULL)
    expect(x.lines()).toHaveLength(1)
  })
})

describe('a command moved to the background for a steer (issue 1660)', () => {
  const tool = (id: string) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      model: 'claude-sonnet',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1800' } }],
    },
  })
  const steered = async (o: Parameters<typeof rig>[0]) => {
    const x = await rig(o)
    await x.say(tool('toolu_m'))
    await x.w.runner.notify('trip') // the steer
    await x.pass(3_000) // the grace ends: the move is asked for
    return x
  }
  it('once the placeholder result closes the tool, a root retry that runs out ends the turn', async () => {
    const x = await steered({})
    expect(x.sdk.last().moves).toEqual(['toolu_m'])
    await x.retry(1)
    await x.pass(FULL)
    expect(x.fired()).toHaveLength(1)
    expect(x.sdk.last().interrupts).toBe(1)
  })
  it('before the placeholder (the CLI said no), the skip still applies: the tool is still open', async () => {
    const x = await steered({ backgroundTasks: { refuse: 100_000 } })
    expect(x.sdk.last().moves.length).toBeGreaterThan(0)
    await x.retry(1)
    await x.pass(FULL)
    expect(x.fired()).toHaveLength(0)
    expect(x.sdk.last().interrupts).toBe(0)
  })
})
