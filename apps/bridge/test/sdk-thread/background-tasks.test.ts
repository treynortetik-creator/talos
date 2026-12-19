// A session whose child runs a background task is not idle-parked while it runs (issue 1660, src/sdk-thread/background-tasks.ts): the
// idle park would end the child's process group and the task with it. The park comes again from the moment the last task ends, and never
// later than the ceiling after the hold began. A cap, an owner park, a Stop and a crash end the child as they always did.
// Real runner as the supervisor builds it (wiring.ts), the fake SDK query and a clock moved by hand: a long jump is `set` then `advance(0)`.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { BACKGROUND_TASK_CEILING_MS, noteBackgroundTasks } from '../../src/sdk-thread/background-tasks.ts'
import { ownerStopWake } from '../../src/sdk-thread/owner-stop.ts'
import type { SdkMessage, SdkQueryFn } from '../../src/sdk-thread/port.ts'
import type { Rec } from '../../src/sdk-thread/rec.ts'
import { idleVictim } from '../../src/sdk-thread/runner-util.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeControl } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const MIN = 60_000
const SDK = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' as const, idleParkMin: 30 }
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'

async function rig() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-bgtasks-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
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
    audit: () => undefined,
    post: async () => 'sent',
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  await w.runner.restore()
  await w.runner.notify('trip') // the session starts and its turn begins
  await flush()
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SESSION, ...m } as never)
    await flush()
  }
  /** The SDK's full list of live tasks. */
  const level = (...ids: string[]) =>
    say({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash', description: 'sleep 3600' })),
    })
  const pass = async (ms: number) => {
    clock.set(clock.now() + ms)
    clock.advance(0)
    await flush()
  }
  /** The turn ends and the session is idle. */
  const idle = async () => {
    sdk.last().finishTurn()
    await flush()
    expect(w.runner.stateOf('trip')).toBe('idle')
  }
  const state = () => w.runner.stateOf('trip')
  return { home, clock, sdk, w, say, level, pass, idle, state }
}
type Rig = Awaited<ReturnType<typeof rig>>

describe('a live background task keeps the session from the idle park', () => {
  it('a list that names a task: no park at 30 minutes, and the park comes 30 minutes after the list is empty', async () => {
    const x = await rig()
    await x.level('t1') // a command moved to the background, or one Claude started there
    await x.idle()
    await x.pass(30 * MIN)
    expect(x.state()).toBe('idle')
    await x.pass(3 * 60 * MIN)
    expect(x.state()).toBe('idle')
    expect(x.sdk.last().closed).toBe(false)
    await x.level() // the task ended
    await x.pass(30 * MIN - 1)
    expect(x.state()).toBe('idle')
    await x.pass(1)
    expect(x.state()).toBe('parked')
  })

  it('a task that ends while the turn still runs changes nothing: the turn’s end arms the park as always', async () => {
    const x = await rig()
    await x.level('t1')
    await x.level()
    await x.idle()
    await x.pass(30 * MIN)
    expect(x.state()).toBe('parked')
  })

  it('a CLI that sends no list is read from the edges: started in the background, ended by its notification', async () => {
    const x = await rig()
    await x.say({ type: 'system', subtype: 'task_started', task_id: 't1', description: 'build', is_backgrounded: true })
    await x.idle()
    await x.pass(2 * 60 * MIN)
    expect(x.state()).toBe('idle')
    await x.say({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed', summary: 'done' })
    await x.pass(30 * MIN)
    expect(x.state()).toBe('parked')
  })

  it('a foreground task, and an ambient one, hold nothing', async () => {
    const x = await rig()
    await x.say({ type: 'system', subtype: 'task_started', task_id: 'f1', description: 'x', is_backgrounded: false })
    await x.say({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'w1', task_type: 'local_bash', description: 'watch', ambient: true }],
    })
    await x.idle()
    await x.pass(30 * MIN)
    expect(x.state()).toBe('parked')
  })

  it('a task whose end never comes parks at the ceiling after the hold began (the first idle fire that found it)', async () => {
    const x = await rig()
    await x.level('t1')
    await x.idle()
    await x.pass(30 * MIN) // the hold begins here
    await x.pass(BACKGROUND_TASK_CEILING_MS - 1)
    expect(x.state()).toBe('idle')
    await x.pass(1)
    expect(x.state()).toBe('parked')
  })

  it('frames about other tasks, every few minutes, do not push the ceiling back', async () => {
    const x = await rig()
    await x.level('t1')
    await x.idle()
    await x.pass(30 * MIN) // the hold begins here
    const steps = BACKGROUND_TASK_CEILING_MS / (5 * MIN)
    for (let i = 1; i <= steps; i++) {
      await x.say({ type: 'system', subtype: 'task_progress', task_id: 'other', description: 'still going' })
      await x.pass(5 * MIN)
      if (i < steps) expect(x.state()).toBe('idle')
    }
    expect(x.state()).toBe('parked')
  })

  it('a hold that ended starts a new count: the list empties, a task starts again, the ceiling runs from the new hold', async () => {
    const x = await rig()
    await x.level('t1')
    await x.idle()
    await x.pass(30 * MIN)
    await x.pass(BACKGROUND_TASK_CEILING_MS - 10 * MIN)
    await x.level() // the task ended: the idle limit starts again
    await x.level('t2')
    await x.pass(30 * MIN) // the new hold begins here
    await x.pass(BACKGROUND_TASK_CEILING_MS - 1)
    expect(x.state()).toBe('idle')
    await x.pass(1)
    expect(x.state()).toBe('parked')
  })

  it('a session with no task is parked at the limit exactly as before', async () => {
    const x = await rig()
    await x.idle()
    await x.pass(30 * MIN - 1)
    expect(x.state()).toBe('idle')
    await x.pass(1)
    expect(x.state()).toBe('parked')
  })

  it('a new child starts with no task: a list the old child sent holds nothing', async () => {
    const x = await rig()
    await x.level('t1')
    x.sdk.last().exit(1) // a crash
    await flush()
    await x.pass(MIN)
    expect(x.sdk.children).toHaveLength(2) // the runner started the session again
    await x.idle()
    await x.pass(30 * MIN)
    expect(x.state()).toBe('parked')
  })
})

describe('what still ends the child at once', () => {
  const live = async (): Promise<Rig> => {
    const x = await rig()
    await x.level('t1')
    await x.idle()
    return x
  }
  it.each(['cap', 'owner'] as const)('a %s park', async (why) => {
    const x = await live()
    await x.w.runner.park('trip', why)
    expect(x.state()).toBe('parked')
    expect(x.sdk.last().closed).toBe(true)
  })

  it('an owner Stop of a running turn', async () => {
    const x = await rig()
    await x.level('t1')
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: x.clock.iso(),
      reason: 'control',
      action: 'command',
      text: ownerStopWake(x.w.runner.entryOf('trip')?.turn_started_at ?? ''),
      by: 'owner',
    })
    await x.w.tick()
    await flush()
    expect(x.sdk.last().interrupts).toBe(1)
    expect(x.state()).toBe('idle')
  })

  it('a crash', async () => {
    const x = await live()
    x.sdk.last().exit(1)
    await flush()
    expect(x.state()).not.toBe('idle')
  })
})

describe('the live cap parks a session that holds a background task last', () => {
  const idleRec = (id: string, idleSince: string, crons = false): Rec =>
    ({ id, gen: 1, state: 'idle', hasCrons: crons, entry: { last_active_at: idleSince } }) as unknown as Rec
  const hold = (rec: Rec) =>
    noteBackgroundTasks(rec, {
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'build' }],
    } as SdkMessage)
  const T = (n: number) => new Date(Date.UTC(2026, 11, 1, 10, n)).toISOString()

  it('the held session is chosen last even when it has been idle the longest', () => {
    const held = idleRec('a-held', T(0))
    const b = idleRec('b', T(10))
    const c = idleRec('c', T(20))
    hold(held)
    expect(idleVictim([held, b, c])?.id).toBe('b')
    expect(idleVictim([held, c])?.id).toBe('c')
  })

  it('the held session is still chosen when it is the only candidate (the cap holds, its build dies)', () => {
    const held = idleRec('a-held', T(0))
    hold(held)
    expect(idleVictim([held])?.id).toBe('a-held')
  })

  it('two held sessions keep the old order between them: no cron job first, then the longest idle', () => {
    const x = idleRec('x', T(5))
    const y = idleRec('y', T(1))
    const z = idleRec('z', T(0), true)
    for (const r of [x, y, z]) hold(r)
    expect(idleVictim([z, x, y])?.id).toBe('y')
    expect(idleVictim([z, x])?.id).toBe('x')
  })

  it('a session whose list emptied, or whose child is new, is no longer held', () => {
    const a = idleRec('a', T(0))
    const b = idleRec('b', T(10))
    hold(a)
    noteBackgroundTasks(a, { type: 'system', subtype: 'background_tasks_changed', tasks: [] } as SdkMessage)
    expect(idleVictim([a, b])?.id).toBe('a')
    hold(a)
    ;(a as { gen: number }).gen = 2 // a new child
    expect(idleVictim([a, b])?.id).toBe('a')
  })
})
