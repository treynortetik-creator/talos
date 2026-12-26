// A steer sent while a long foreground command runs (issue 1660, src/sdk-thread/steer-move.ts): three seconds after the tool started, the
// runner asks the CLI to move that one tool to the background, so Claude reads the steer at once. Real runner as the supervisor builds
// it (wiring.ts), the fake SDK query, a temp home and a clock moved by hand. The retries are armed only after each answer settles, so
// every step is `advance` then `flush`; a long jump is `set` then `advance(0)`.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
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
    const server = createServer((c) => c.on('error', () => {}).on('data', (d) => d.includes('first_read') && c.end()))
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
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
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
  const moves = () => sdk.children.flatMap((c) => c.moves)
  const heard = (e: string) => audits.filter(([a]) => a === e)
  return { home, clock, sdk, w, audits, say, calls, bash, result, steer, step, pass, stop, moves, heard, turn }
}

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
})

describe('what is never moved', () => {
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

  it('a command is not moved while a later call of the same step is still open', async () => {
    const x = await rig()
    await x.calls({ id: 'toolu_a' }, { id: 'toolu_b' })
    await x.steer()
    await x.step(30_000)
    expect(x.moves()).toEqual(['toolu_b'])
    await x.step(1000) // the later call is answered now: nothing waits for the first one's output any more
    expect(x.moves()).toEqual(['toolu_b', 'toolu_a'])
  })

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
})
