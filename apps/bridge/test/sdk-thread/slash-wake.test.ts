// The supervisor half of a slash command for an SDK thread: the runner's tick (wiring.ts) takes the hub's `command` wake, and every answer is posted in the thread.
import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WAKE_COMMAND_MAX, WORKER_POINTER_TEXT, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, scriptedSdkQuery, sdkCompactBoundary, sdkResult } from '@talos-app/testkit'
import { ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import { SLASH_WORDS } from '../../src/sdk-thread/slash.ts'
import { writeCommand } from '../../src/worker/files.ts'
import { giveSession } from '../../src/worker-lifecycle/index.ts'
import { flush, SID, wired } from './rig.ts'

const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const COMMANDS = [{ name: 'compact' }, { name: 'context' }, { name: 'usage' }]

async function rig(
  turn: Parameters<typeof scriptedSdkQuery>[0][number] = [sdkCompactBoundary({ postTokens: 800 }), sdkResult()],
  thread: () => WorkerThread = () => SDK,
) {
  const sdk = scriptedSdkQuery([[], turn], { commands: COMMANDS })
  const { home, clock, posts, w } = wired(sdk, thread)
  await w.runner.restore()
  // an idle session: a pointer started it and its turn ended
  await w.runner.notify('trip')
  await flush()
  sdk.last().finishTurn()
  await flush()
  expect(w.runner.stateOf('trip')).toBe('idle')
  posts.length = 0 // the pointer turn claimed nothing: its notice is not what is tested here
  const command = (text: string, by?: 'owner', at = clock.iso()) =>
    writeCommand(home, { v: 1, thread_id: 'trip', message_ids: [], at, reason: 'control', action: 'command', text, by })
  const typed = () => sdk.last().inputs.map((m) => (m as { message: { content: string } }).message.content)
  return { home, clock, sdk, w, posts, command, typed }
}

describe('a command wake on the runner’s tick', () => {
  it('answers sign-in and sign-out in the thread without typing them', async () => {
    for (const line of ['/logout now', '/LOGOUT', '/login']) {
      const x = await rig()
      x.command(line)
      await x.w.tick().then(flush)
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
  ]
  for (const [name, body] of refused)
    it(`a wake with ${name} is refused, not executed`, async () => {
      const x = await rig()
      raw(x.home, body(x.clock.iso()))
      await x.w.tick().then(flush)
      expect(x.typed()).toEqual([WORKER_POINTER_TEXT])
      expect(x.posts).toEqual([])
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
      await x.w.tick().then(flush)
      x.clock.advance(1000)
    }
    const typed = x.sdk.children.slice(1).flatMap((c) => c.inputs as Array<{ message: { content: string } }>)
    expect([typed.map((m) => m.message.content), x.posts.map(([, text]) => text)]).toEqual([[...runs], [says]])
  }
})

it('says how a compaction the owner asked for ended, once, and nothing for one nobody asked for', async () => {
  const boundary = sdkCompactBoundary({ postTokens: 30_000 })
  const failed = { type: 'system', subtype: 'status', status: null, compact_result: 'failed' }
  const short = { ...failed, compact_error: 'Not enough messages to compact.' }
  const job = { ...sdkResult(), origin: { kind: 'task-notification' } }
  for (const [turn, by, read, end] of [
    [[boundary, sdkResult()], 'owner', true, ['Compacted. This chat is 14% full now.']],
    [[sdkCompactBoundary(), sdkResult()], 'owner', false, ['Compacted.']],
    [[failed, sdkResult()], 'owner', false, ["Compacting didn't work."]],
    [[short, sdkResult()], 'owner', false, [SLASH_WORDS.compactTooShort]],
    [[], 'owner', 'stop', []], // stopped by the owner: the cut compaction counts as failed
    [[boundary, sdkResult()], undefined, false, []],
    [[job, sdkCompactBoundary(), sdkResult()], 'owner', false, ['Compacted.']], // a background job's turn came first
    [[], 'owner', false, []], // the session crashes while compacting
  ] as const) {
    const x = await rig([...turn])
    if (read) x.sdk.last().getContextUsage = async () => ({ totalTokens: 28_000, maxTokens: 1_000_000 }) as never
    if (read) writeFileSync(join(x.home, 'workers/trip/sdk-context.json'), '{"window":200000}')
    x.command('/compact', by)
    await x.w.tick().then(flush)
    if (read === 'stop') {
      x.command(ownerStopWake(x.w.runner.entryOf('trip')?.turn_started_at ?? ''), by)
      await x.w.tick().then(flush)
      x.sdk.last().say(failed)
      x.sdk.last().say(sdkResult({ subtype: 'error_during_execution' }))
      await flush()
    } else if (!turn.length) {
      x.sdk.last().exit(1)
      await flush()
      await x.w.runner.notify('trip').then(flush)
    }
    x.sdk.last().say(boundary) // a later one, made by itself
    x.sdk.last().finishTurn()
    await flush()
    const said = x.posts.map(([, text]) => text).filter((text) => /^(Compact|There)/.test(text))
    expect(said).toEqual([SLASH_WORDS.compacting, ...end])
  }
})

it('a /compact in a chat the terminal still holds is not running; once handed over, it wakes that conversation', async () => {
  const sdk = scriptedSdkQuery([[]], { commands: COMMANDS })
  let held = true
  const { home, clock, w } = wired(sdk, () => SDK, { paneHolds: () => held })
  await w.runner.restore()
  expect((await w.runner.slash('trip', '/compact')).text).toBe(SLASH_WORDS.notRunning)
  held = false
  giveSession(home, 'trip', SID(9))
  await w.tick().then(flush)
  void w.runner.slash('trip', '/compact')
  await flush()
  clock.advance(100)
  await flush()
  expect(w.runner.entryOf('trip')?.session_id).toBe(SID(9))
  expect(sdk.last().inputs).toMatchObject([{ message: { content: '/compact' } }])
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
    await x.w.tick().then(flush)
    expect(x.posts).toEqual([['trip', SLASH_WORDS.moved]])
    to('sdk')
    x.clock.advance(60_000)
    await x.w.tick().then(flush)
    await x.w.runner.notify('trip').then(flush)
    expect(
      x.sdk.children
        .flatMap((c) => c.inputs)
        .map((m) => JSON.stringify(m))
        .join(),
    ).not.toContain('/compact')
    expect(x.posts.filter(([, text]) => text !== SLASH_WORDS.moved)).toEqual([])
  })
})
