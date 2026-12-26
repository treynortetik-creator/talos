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
import { ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { REQUEST_SILENCE_MS } from '../../src/sdk-thread/request-watch.ts'
import { requestSilenceLine } from '../../src/sdk-thread/stop-reason.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeStop } from '../../src/worker/files.ts'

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
    const server = createServer((c) => c.on('error', () => {}).on('data', (d) => d.includes('first_read') && c.end()))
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
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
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
    writeStop(home, {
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
})
