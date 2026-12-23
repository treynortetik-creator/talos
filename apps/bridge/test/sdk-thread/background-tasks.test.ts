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
import type { SdkMessage, SdkQueryFn } from '../../src/sdk-thread/port.ts'
import type { Rec } from '../../src/sdk-thread/rec.ts'
import { idleVictim } from '../../src/sdk-thread/runner-util.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'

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

  it('two held sessions keep the old order between them: no cron job first, then the longest idle', () => {
    const x = idleRec('x', T(5))
    const y = idleRec('y', T(1))
    const z = idleRec('z', T(0), true)
    for (const r of [x, y, z]) hold(r)
    expect(idleVictim([z, x, y])?.id).toBe('y')
    expect(idleVictim([z, x])?.id).toBe('x')
  })
})
