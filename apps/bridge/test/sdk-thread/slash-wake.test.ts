// The supervisor half of a slash command for an SDK thread: the runner's tick (wiring.ts) takes the hub's `command` wake, and every answer is posted in the thread.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WAKE_COMMAND_MAX, WORKER_POINTER_TEXT, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, scriptedSdkQuery, sdkCompactBoundary, sdkResult } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { SLASH_WORDS } from '../../src/sdk-thread/slash.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeCommand } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const COMMANDS = [{ name: 'compact' }, { name: 'context' }, { name: 'usage' }]

async function rig(
  turn: Parameters<typeof scriptedSdkQuery>[0][number] = [sdkCompactBoundary({ postTokens: 800 }), sdkResult()],
  thread: () => WorkerThread = () => SDK,
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slashwake-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = scriptedSdkQuery([[], turn], { commands: COMMANDS })
  const posts: Array<[string, string]> = []
  const w = createSdkRunner({
    home,
    threads: () => [thread()],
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
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => undefined,
    post: async (t, text) => {
      posts.push([t, text])
      return 'sent'
    },
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  await w.runner.restore()
  // an idle session: a pointer started it and its turn ended
  await w.runner.notify('trip')
  await flush()
  sdk.last().finishTurn()
  await flush()
  expect(w.runner.stateOf('trip')).toBe('idle')
  posts.length = 0 // the pointer turn claimed nothing: its notice is not what is tested here
  const command = (text: string, at = clock.iso()) =>
    writeCommand(home, { v: 1, thread_id: 'trip', message_ids: [], at, reason: 'control', action: 'command', text })
  const typed = () => sdk.last().inputs.map((m) => (m as { message: { content: string } }).message.content)
  return { home, clock, sdk, w, posts, command, typed }
}

describe('a command wake on the runner’s tick', () => {
  it('answers sign-in and sign-out in the thread without typing them', async () => {
    for (const line of ['/logout now', '/LOGOUT', '/login']) {
      const x = await rig()
      x.command(line)
      await x.w.tick()
      await flush()
      const words = line === '/login' ? 'Sign in to Claude' : 'only in Claude Code itself'
      expect(x.posts).toEqual([['trip', expect.stringContaining(words)]])
      expect(x.typed()).toEqual([WORKER_POINTER_TEXT])
    }
  })

  // written by hand: the hub's own writer refuses these, so a file of this kind comes from something else
  const raw = (home: string, body: Record<string, unknown>) => {
    const dir = join(home, 'workers', 'trip')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'control'),
      JSON.stringify({ v: 1, thread_id: 'trip', message_ids: [], reason: 'control', ...body }),
    )
  }
  const refused: Array<[string, (at: string) => Record<string, unknown>]> = [
    ['oversized text', (at) => ({ at, action: 'command', text: `/compact ${'x'.repeat(WAKE_COMMAND_MAX)}` })],
    ['text with a newline', (at) => ({ at, action: 'command', text: '/compact\n/config' })],
    ['no text', (at) => ({ at, action: 'command' })],
  ]
  for (const [name, body] of refused)
    it(`a wake with ${name} is refused, not executed`, async () => {
      const x = await rig()
      raw(x.home, body(x.clock.iso()))
      await x.w.tick()
      await flush()
      expect(x.typed()).toEqual([WORKER_POINTER_TEXT])
      expect(x.posts).toEqual([])
      expect(x.w.runner.stateOf('trip')).toBe('idle') // not parked either
    })
})

it('a command wakes a thread that sleeps and runs once; one the owner stopped stays down', async () => {
  for (const [why, runs, says] of [
    ['idle', ['/usage'], 'Sent /usage to the session.'],
    ['owner', [], SLASH_WORDS.notRunning],
  ] as const) {
    const x = await rig()
    await x.w.runner.park('trip', why)
    x.command('/usage')
    for (let i = 0; i < 20; i++) {
      await x.w.tick()
      await flush()
      x.clock.advance(1000)
    }
    const typed = x.sdk.children.slice(1).flatMap((c) => c.inputs as Array<{ message: { content: string } }>)
    expect([typed.map((m) => m.message.content), x.posts.map(([, text]) => text)]).toEqual([[...runs], [says]])
  }
})

// #1821: a command the owner was told is on its way sits in a file of its own; every other writer of a thread's files runs beside it
describe('what a waiting command or Stop meets before the runner reads it (#1821)', () => {
  // the terminal (the phone's, the Mac's own menu) and Settings all only change the runtime: the runner sees that and nothing else
  const moved = async (left: (x: Awaited<ReturnType<typeof rig>>) => void, turn?: Parameters<typeof rig>[0]) => {
    let runtime: 'sdk' | 'cli' = 'sdk'
    const x = await rig(turn, () => ({ ...SDK, runtime }))
    left(x)
    const to = (r: 'sdk' | 'cli') => {
      runtime = r
    }
    return { x, to }
  }

  it('a /compact unread when the thread moves to the terminal: the owner is told, and it never runs after a return', async () => {
    const { x, to } = await moved((r) => r.command('/compact'))
    to('cli')
    await x.w.tick()
    await flush()
    expect(x.posts).toEqual([['trip', SLASH_WORDS.moved]])
    to('sdk')
    x.clock.advance(60_000)
    await x.w.tick()
    await flush()
    await x.w.runner.notify('trip')
    await flush()
    expect(
      x.sdk.children
        .flatMap((c) => c.inputs)
        .map((m) => JSON.stringify(m))
        .join(),
    ).not.toContain('/compact')
    expect(x.posts.filter(([, text]) => text !== SLASH_WORDS.moved)).toEqual([])
  })
})
