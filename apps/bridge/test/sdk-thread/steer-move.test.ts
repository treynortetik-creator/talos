// A steer sent while a long foreground command runs (issue 1660, src/sdk-thread/steer-move.ts): three seconds after the tool started, the
// runner asks the CLI to move that one tool to the background, so Claude reads the steer at once. Real runner as the supervisor builds
// it (wiring.ts), the fake SDK query, a temp home and a clock moved by hand. The retries are armed only after each answer settles, so
// every step is `advance` then `flush`; a long jump is `set` then `advance(0)`.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkQuery, SdkQueryFn } from '../../src/sdk-thread/port.ts'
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
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

type Sent = { message: { content: string }; priority?: string; uuid?: string }

async function rig(o: Parameters<typeof fakeSdkQuery>[0] = {}, withHub = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-steermove-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery({ commands: [{ name: 'compact' }], ...o })
  const audits: Array<[string, Record<string, string>]> = []
  let hubSock: string | undefined
  if (withHub) {
    // a hub that only listens: an owner card opened on the thread stays open, which is all these tests need
    const sockDir = realpathSync(mkdtempSync(join(tmpdir(), 'tk-sm-sock-')))
    dirs.push(sockDir)
    hubSock = join(sockDir, 'hub.sock')
    const server = createServer((c) => c.on('error', () => undefined))
    servers.push(server)
    await new Promise<void>((r) => server.listen(hubSock, r))
  }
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
    post: async () => 'sent',
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
    ...(hubSock ? { hubSock } : {}),
  })
  await w.runner.restore()
  await w.runner.notify('trip') // a pointer wake starts the session and its turn begins
  await flush()
  const turn = () => w.runner.entryOf('trip')?.turn_started_at ?? ''
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SESSION, ...m } as never)
    await flush()
  }
  let n = 0
  /** A root assistant message with these tool calls (one message id each time). */
  const calls = (...tools: Array<{ id: string; name?: string; input?: Record<string, unknown>; parent?: string }>) =>
    say({
      type: 'assistant',
      parent_tool_use_id: tools[0]?.parent ?? null,
      message: {
        id: `msg_${++n}`,
        role: 'assistant',
        content: tools.map((t) => ({
          type: 'tool_use',
          id: t.id,
          name: t.name ?? 'Bash',
          input: t.input ?? { command: 'sleep 600' },
        })),
      },
    })
  const bash = (id = 'toolu_b1', input?: Record<string, unknown>) => calls({ id, ...(input ? { input } : {}) })
  const result = (id: string) =>
    say({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
    })
  /** The owner's message while the turn runs: the steer. Its message, once sent. */
  const steer = async () => {
    await w.runner.notify('trip')
    await flush()
    return sdk.last().inputs[1] as Sent | undefined
  }
  const step = async (ms: number) => {
    clock.advance(ms)
    await flush()
  }
  /** Time passes with nothing said: `set` to the instant, then every timer due by then fires once. */
  const pass = async (ms: number) => {
    clock.set(clock.now() + ms)
    await step(0)
  }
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
  const moves = () => sdk.children.flatMap((c) => c.moves)
  const heard = (e: string) => audits.filter(([a]) => a === e)
  return { home, clock, sdk, w, audits, say, calls, bash, result, steer, step, pass, stop, moves, heard, turn }
}
const sdkOf = (x: Awaited<ReturnType<typeof rig>>) => x.sdk

describe('a steer during a foreground command is moved to the background after the grace', () => {
  it('asks for the tool three seconds after it started, the placeholder result closes it, and the steer is taken as usual', async () => {
    const x = await rig()
    await x.bash()
    await x.step(2000)
    const s = await x.steer()
    expect(s?.priority).toBe('next')
    await x.step(999)
    expect(x.moves()).toEqual([])
    await x.step(1)
    expect(x.moves()).toEqual(['toolu_b1'])
    const said = x.sdk
      .last()
      .said.filter((m) => m.type === 'user')
      .at(-1) as { type: string; message: { content: Array<{ tool_use_id: string }> } }
    expect(said.type).toBe('user')
    expect(said.message.content[0]?.tool_use_id).toBe('toolu_b1')
    expect(x.heard('sdk_steer_moved')).toEqual([['sdk_steer_moved', expect.objectContaining({ thread: 'trip' })]])
    x.sdk.last().fold(s?.uuid as string)
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    expect(x.sdk.last().inputs).toHaveLength(2) // no pointer on top of the steer: nothing is owed
    await x.pass(60_000)
    expect(x.moves()).toEqual(['toolu_b1'])
  })

  it('a tool that has run longer than the grace moves at once, through a timer and never inside the notify', async () => {
    const x = await rig()
    await x.bash()
    await x.pass(10_000)
    await x.steer()
    expect(x.moves()).toEqual([])
    await x.step(0)
    expect(x.moves()).toEqual(['toolu_b1'])
  })

  it('a steer before any tool: the grace counts from the tool', async () => {
    const x = await rig()
    await x.steer()
    await x.pass(20_000)
    await x.bash()
    await x.step(2999)
    expect(x.moves()).toEqual([])
    await x.step(1)
    expect(x.moves()).toEqual(['toolu_b1'])
  })

  it('a false answer is asked again a second later', async () => {
    const x = await rig({ backgroundTasks: { refuse: 1 } })
    await x.bash()
    await x.steer()
    await x.step(3000)
    expect(x.moves()).toHaveLength(1)
    await x.step(999)
    expect(x.moves()).toHaveLength(1)
    await x.step(1)
    expect(x.moves()).toEqual(['toolu_b1', 'toolu_b1'])
    expect(x.heard('sdk_steer_moved')).toHaveLength(1)
  })

  it('always false: fifteen asks, then it gives up, audits it, and the unread steer is held as before', async () => {
    const x = await rig({ backgroundTasks: { refuse: 1000 } })
    await x.bash()
    await x.steer()
    await x.step(3000)
    for (let i = 0; i < 25; i++) await x.step(1000)
    expect(x.moves()).toHaveLength(15)
    expect(x.heard('sdk_steer_move_gave_up')).toHaveLength(1)
    expect(x.heard('sdk_steer_moved')).toEqual([])
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('running') // held for the steer's own turn
    expect(x.sdk.last().inputs).toHaveLength(2)
  })

  it('a throw is audited once and not asked again; a child with no such method is never asked; a hung ask is asked once and a Stop is clean', async () => {
    const t = await rig({ backgroundTasks: 'throw' })
    await t.bash()
    await t.steer()
    await t.step(3000)
    await t.step(30_000)
    expect(t.moves()).toHaveLength(1)
    expect(t.heard('sdk_steer_move_failed')).toHaveLength(1)
    const n = await rig({ backgroundTasks: 'none' })
    await n.bash()
    await n.steer()
    await n.step(30_000)
    expect(n.sdk.last().backgroundTasks).toBeUndefined()
    expect(n.moves()).toEqual([])
    const h = await rig({ backgroundTasks: 'hang' })
    await h.bash()
    await h.steer()
    await h.step(3000)
    await h.step(30_000)
    expect(h.moves()).toHaveLength(1)
    h.stop()
    await h.w.tick()
    await flush()
    expect(h.sdk.last().interrupts).toBe(1)
    expect(['idle', 'parked']).toContain(h.w.runner.stateOf('trip'))
    expect(h.moves()).toHaveLength(1)
  })

  it('two tools in one message are both asked for, by their ids', async () => {
    const x = await rig()
    await x.calls({ id: 'toolu_a' }, { id: 'toolu_b' })
    await x.steer()
    await x.step(3000)
    expect(x.moves().sort()).toEqual(['toolu_a', 'toolu_b'])
  })
})

describe('a moved command outlives its turn without keeping the session awake for ever', () => {
  it('the idle park waits while the moved command runs and comes 30 minutes after it ends', async () => {
    const x = await rig()
    await x.bash()
    const s = await x.steer()
    await x.step(3000)
    expect(x.moves()).toEqual(['toolu_b1'])
    x.sdk.last().fold(s?.uuid as string)
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    await x.pass(2 * 60 * 60_000)
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    x.sdk.last().endBackground('toolu_b1')
    await flush()
    await x.pass(30 * 60_000 - 1)
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    await x.pass(1)
    expect(x.w.runner.stateOf('trip')).toBe('parked')
  })
})

describe('what is never moved', () => {
  it('no steer: a long command is left alone', async () => {
    const x = await rig()
    await x.bash()
    await x.pass(20_000)
    await x.step(20_000)
    expect(x.moves()).toEqual([])
  })

  it('a maintenance turn takes no steer, so nothing is moved', async () => {
    const x = await rig()
    x.sdk.last().finishTurn()
    await flush()
    expect((await x.w.runner.slash('trip', '/compact keep notes')).ok).toBe(true)
    await x.w.runner.notify('trip')
    await x.bash()
    await x.step(30_000)
    expect(x.moves()).toEqual([])
  })

  it.each([
    ['one started in the background', { id: 'toolu_x', input: { command: 'x', run_in_background: true } }],
    ['a Read', { id: 'toolu_x', name: 'Read', input: { file_path: '/home/alex/a' } }],
    ['an Edit', { id: 'toolu_x', name: 'Edit', input: {} }],
    ['a subagent’s Bash', { id: 'toolu_x', parent: 'toolu_agent' }],
  ])('%s', async (_n, tool) => {
    const x = await rig()
    await x.calls(tool)
    await x.steer()
    await x.step(30_000)
    expect(x.moves()).toEqual([])
  })

  it.each(['Agent', 'Task'])(
    'a root %s is never moved: its owner cards would be withdrawn with the turn',
    async (name) => {
      const x = await rig()
      await x.calls({ id: 'toolu_ag', name, input: { prompt: 'x' } })
      await x.steer()
      await x.step(30_000)
      expect(x.moves()).toEqual([])
    },
  )

  it('a Bash that waits on its own approval card is not moved; it is, a full grace after the card is gone', async () => {
    const x = await rig({}, true)
    await x.bash('toolu_b1')
    const ac = new AbortController()
    void x.sdk.last().canUseTool?.('Bash', { command: 'make' }, { signal: ac.signal, toolUseID: 'toolu_b1' })
    for (let i = 0; i < 200 && (x.w.runner.asksOf('trip')?.pending().length ?? 0) === 0; i++)
      await new Promise((r) => setTimeout(r, 5))
    expect(x.w.runner.asksOf('trip')?.pending()).toEqual(['toolu_b1'])
    await x.steer()
    for (let i = 0; i < 10; i++) await x.step(1000)
    expect(x.moves()).toEqual([])
    ac.abort() // the card is answered: the command starts now
    await flush()
    await x.step(2999) // a short approved command (a push) is never moved: the grace starts again, seen within a second of the answer
    expect(x.moves()).toEqual([])
    await x.step(1001)
    expect(x.moves()).toEqual(['toolu_b1'])
  })

  it('a held steer’s own turn, and a command that starts after a successful move', async () => {
    const x = await rig()
    await x.bash('toolu_a')
    await x.steer()
    await x.step(3000)
    expect(x.moves()).toEqual(['toolu_a'])
    await x.bash('toolu_b')
    await x.step(30_000)
    expect(x.moves()).toEqual(['toolu_a'])
    const y = await rig()
    await y.steer()
    y.sdk.last().finishTurn() // not folded in: held for its own turn
    await flush()
    await y.bash()
    await y.step(30_000)
    expect(y.moves()).toEqual([])
  })
})

describe('what cancels the wait during the grace', () => {
  const cases: Array<[string, (x: Awaited<ReturnType<typeof rig>>, uuid: string) => Promise<unknown> | unknown]> = [
    [
      'an owner Stop',
      async (x) => {
        x.stop()
        await x.w.tick()
      },
    ],
    ['the turn’s end', (x) => x.sdk.last().finishTurn()],
    ['a park', (x) => void x.w.runner.park('trip', 'owner')],
    ['the child’s exit', (x) => x.sdk.last().exit(1)],
    ['the runner’s stop', (x) => x.w.runner.stop('trip')],
    ['a detach', (x) => x.w.runner.detach()],
    ['the tool’s own result', (x) => x.result('toolu_b1')],
    ['an echo of the steer', (x, u) => x.say({ type: 'system', subtype: 'thinking_tokens', user_message_uuid: u })],
    ['the CLI starting the steer', (x, u) => x.say({ type: 'command_lifecycle', state: 'started', command_uuid: u })],
  ]
  it.each(cases)('%s leaves no ask', async (_n, act) => {
    const x = await rig()
    await x.bash()
    await x.step(1000)
    const s = await x.steer()
    await act(x, s?.uuid as string)
    await flush()
    await x.step(5000)
    expect(x.moves()).toEqual([])
    expect(sdkOf(x).children.flatMap((c) => c.moves)).toEqual([])
  })
})

describe('the port', () => {
  it('the SDK’s own backgroundTasks fits the runner’s port', () => {
    const fits: Query['backgroundTasks'] extends NonNullable<SdkQuery['backgroundTasks']> ? true : never = true
    expect(fits).toBe(true)
  })
})
