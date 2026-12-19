// The owner's Stop on an SDK thread, runner half (issue 249; the hub half is test/sdk-stop-hub.test.ts): the runner's tick takes the
// `command` wake that carries OWNER_STOP_TEXT and interrupts the turn that is running. Fake SDK query, the runner as the supervisor
// builds it (wiring.ts), a temp home and a clock moved by hand.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { LATE_STOP_LINE, OWNER_STOP_LINE, ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { SLASH_WORDS } from '../../src/sdk-thread/slash.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeControl } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

async function rig(o: Parameters<typeof fakeSdkQuery>[0] = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-ownerstop-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery(o)
  const posts: Array<[string, string]> = []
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
  // a pointer wake starts the session and its turn begins
  await w.runner.notify('trip')
  await flush()
  const turn = () => w.runner.entryOf('trip')?.turn_started_at ?? ''
  const stop = (over: { at?: string; by?: 'owner' | 'main'; turn?: string } = {}) =>
    writeControl(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: over.at ?? clock.iso(),
      reason: 'control',
      action: 'command',
      text: ownerStopWake(over.turn ?? turn()),
      by: over.by ?? 'owner',
    })
  return { home, clock, sdk, w, posts, stop, turn }
}

describe('the owner’s stop wake on the runner’s tick', () => {
  it('mid-turn: the turn is interrupted once and the thread gets one stop line', async () => {
    const x = await rig()
    expect(x.w.runner.stateOf('trip')).toBe('running')
    x.posts.length = 0
    x.stop()
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.posts).toEqual([['trip', OWNER_STOP_LINE]])
    expect(x.w.runner.stateOf('trip')).toBe('idle') // the session stays up, its turn is over
    // the wake is taken once: another tick does nothing more
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.posts).toHaveLength(1)
  })

  it('drops the pending steer when the owner stops its turn', async () => {
    const x = await rig()
    await x.w.runner.notify('trip')
    await flush()
    x.stop()
    await x.w.tick()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('parked')
    x.clock.advance(1)
    await flush()
    expect(x.sdk.children).toHaveLength(1)
    expect(x.sdk.last().inputs).toHaveLength(2)
    expect(x.sdk.last().turnOpen && !x.sdk.last().closed).toBe(false)
  })

  it('a Stop during the grace of a steered command asks for no move (issue 1660)', async () => {
    const x = await rig()
    x.sdk.last().say({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_s', name: 'Bash', input: { command: 'sleep 600' } }],
      },
    })
    await flush()
    await x.w.runner.notify('trip') // the steer
    x.clock.advance(1_000)
    x.stop()
    await x.w.tick()
    await flush()
    x.clock.advance(10_000)
    await flush()
    expect(x.sdk.children.flatMap((c) => c.moves)).toEqual([])
  })

  it('delivers a message after the pending steer once even when Stop cancels the steer', async () => {
    const x = await rig()
    await x.w.runner.notify('trip')
    await x.w.runner.notify('trip')
    x.stop()
    await x.w.tick()
    await flush()
    x.clock.advance(1)
    await flush()
    expect(x.sdk.children).toHaveLength(2)
    expect(x.sdk.last().inputs).toHaveLength(1)
  })

  it('does not retry a stopped text turn when the child exits before its result', async () => {
    const x = await rig({ interruptEndsTurn: false })
    x.stop()
    await x.w.tick()
    x.sdk.last().exit(1)
    await flush()
    x.clock.advance(60_000)
    await flush()
    expect(x.sdk.children).toHaveLength(1)
  })

  it('after the turn ended: nothing is interrupted, the owner is told it was too late, the session is as it was', async () => {
    const x = await rig()
    const t1 = x.turn()
    x.sdk.last().finishTurn()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    x.posts.length = 0
    x.stop({ turn: t1 })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.posts).toEqual([['trip', LATE_STOP_LINE]])
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    expect(x.sdk.last().inputs.map((m) => (m as { message: { content: string } }).message.content)).toEqual([
      WORKER_POINTER_TEXT,
    ])
  })

  it('an interrupt that is never answered ends the session within the bound, parked, with the one line', async () => {
    const x = await rig({ interruptNever: true })
    x.posts.length = 0
    x.stop()
    const ticking = x.w.tick()
    await flush()
    x.clock.advance(5_000) // the interrupt wait of group.ts: it never answered, so the session is closed
    await flush()
    x.clock.advance(1)
    await flush()
    await ticking
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.posts).toEqual([['trip', OWNER_STOP_LINE]])
    expect(x.w.runner.stateOf('trip')).toBe('parked')
  })

  it('a stop that is stale is not carried out and the owner is told; one not from the owner is dropped silently', async () => {
    const x = await rig()
    x.posts.length = 0
    x.stop({ at: new Date(x.clock.now() - 6 * 60_000).toISOString() })
    await x.w.tick()
    await flush()
    expect(x.posts).toEqual([['trip', SLASH_WORDS.stale]])
    x.posts.length = 0
    x.stop({ by: 'main' })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.posts).toEqual([])
    expect(x.w.runner.stateOf('trip')).toBe('running')
  })

  it('a stop for the first turn taken after a second turn began does not touch the second', async () => {
    const x = await rig()
    const t1 = x.turn()
    x.sdk.last().finishTurn()
    await flush()
    x.clock.advance(60_000)
    await x.w.runner.notify('trip')
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.turn()).not.toBe(t1)
    x.posts.length = 0
    x.stop({ turn: t1 })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.posts).toEqual([['trip', LATE_STOP_LINE]])
  })

  it('a double tap on one turn gives one interrupt and one line', async () => {
    const x = await rig()
    const t1 = x.turn()
    x.posts.length = 0
    x.stop({ turn: t1 })
    await x.w.tick()
    await flush()
    x.stop({ turn: t1 })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.posts).toEqual([['trip', OWNER_STOP_LINE]])
  })

  it('a stop that names no turn stops nothing', async () => {
    const x = await rig()
    x.posts.length = 0
    x.stop({ turn: '' })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(0)
    expect(x.w.runner.stateOf('trip')).toBe('running')
  })
})

it('keeps a later turn running when the previous interrupt times out', async () => {
  const x = await rig({ interruptNever: true })
  x.stop()
  const ticking = x.w.tick()
  await flush()
  expect(x.sdk.last().interrupts).toBe(1)
  x.sdk.last().finishTurn()
  await flush()
  x.clock.advance(1)
  x.sdk.last().say({ type: 'assistant', message: { role: 'assistant', content: [] } })
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('running')
  x.clock.advance(5000)
  await flush()
  x.clock.advance(5000)
  await ticking
  expect(x.w.runner.stateOf('trip')).toBe('running')
})

it('distinguishes consecutive turns that start on the same clock tick', async () => {
  const x = await rig()
  const first = x.turn()
  x.sdk.last().finishTurn()
  await flush()
  await x.w.runner.notify('trip')
  x.stop({ turn: first })
  await x.w.tick()
  expect(x.sdk.last().interrupts).toBe(0)
  expect(x.turn()).not.toBe(first)
  expect(x.w.runner.stateOf('trip')).toBe('running')
})
