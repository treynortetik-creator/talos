// A thread stopped by the crash loop (five exits in 15 minutes) starts again when the owner or Main asks for it (restart, fresh, resume),
// at once and not when the crashes are old enough (#2169). Nothing else may start it: not a message, not Talos's own restart, not a wake that
// is no control. And the guard stands again from the asked start on, so a session that still crashes is stopped again.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type WakeFileT, WORKER_CRASH_LOOP, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const ACTIONS = ['restart', 'fresh', 'resume'] as const

function rig() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-crashloop-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  let env: Record<string, string> | null = { PATH: '/usr/bin', HOME: '/home/alex' }
  let n = 0
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads: () => [SDK],
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    post: async () => 'sent',
    loginEnv: () => env,
    sessionSaved: () => true,
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => {},
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  const tick = async () => {
    await w.tick()
    await flush()
  }
  const message = async () => {
    writeWake(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
    await tick()
  }
  const control = async (action: (typeof ACTIONS)[number], over: Partial<WakeFileT> = {}) => {
    writeControl(home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: clock.iso(),
      reason: 'control',
      action,
      ...over,
    })
    await tick()
  }
  const crash = async () => {
    if (w.runner.stateOf('trip') === 'running') sdk.last().finishTurn()
    await flush()
    sdk.last().exit(1)
    await flush()
  }
  /** Messages start it and it crashes, `times` times. */
  const crashes = async (times: number) => {
    for (let i = 0; i < times; i++) {
      await message()
      await crash()
    }
  }
  const saved = () => JSON.parse(readFileSync(sdkWorkersPath(home), 'utf8')).threads.trip
  const setEnv = (e: typeof env) => {
    env = e
  }
  return { home, clock, sdk, w, message, control, crash, crashes, saved, setEnv }
}

/** A thread the crash loop stopped, a minute ago. */
async function looped() {
  const x = rig()
  await x.w.runner.restore()
  await x.crashes(WORKER_CRASH_LOOP.count)
  expect(x.w.runner.stateOf('trip')).toBe('failed')
  expect(x.w.runner.entryOf('trip')?.error?.code).toBe('crash_loop')
  x.clock.advance(60_000)
  return { ...x, before: x.sdk.children.length }
}

describe('a start the owner or Main asked for after a crash loop (#2169)', () => {
  it.each(ACTIONS.flatMap((a) => [[a, 'owner'] as const, [a, 'main'] as const, [a, 'nobody named'] as const]))(
    '%s (by %s) starts the session at once',
    async (action, by) => {
      const x = await looped()
      const old = x.w.runner.entryOf('trip')?.session_id
      await x.control(action, by === 'nobody named' ? {} : { by })
      expect(x.sdk.children.length).toBe(x.before + 1)
      expect(x.w.runner.stateOf('trip')).toBe('idle')
      expect(x.saved()).toMatchObject({ restarts: [], error: null })
      if (action === 'fresh') expect(x.w.runner.entryOf('trip')?.session_id).not.toBe(old)
      else expect(x.w.runner.entryOf('trip')?.session_id).toBe(old)
    },
  )

  it('is started by the hold too, when the asked start had to wait', async () => {
    const x = await looped()
    x.setEnv(null)
    await x.control('restart')
    expect(x.sdk.children.length).toBe(x.before)
    x.setEnv({ PATH: '/usr/bin', HOME: '/home/alex' })
    x.clock.advance(31_000)
    await flush()
    expect(x.sdk.children.length).toBe(x.before + 1)
  })

  it('is stopped again when it goes on crashing: the count starts over, the guard stays', async () => {
    const x = await looped()
    await x.control('restart')
    await x.crash() // the asked start is the first of the new count
    expect(x.w.runner.stateOf('trip')).toBe('parked')
    await x.crashes(WORKER_CRASH_LOOP.count - 1)
    expect(x.w.runner.entryOf('trip')?.error?.code).toBe('crash_loop')
    const n = x.sdk.children.length
    await x.message()
    expect(x.sdk.children.length).toBe(n)
  })

  it('a restart that waits for a running turn forgets the earlier crashes: one more crash is not the fifth', async () => {
    const x = rig()
    await x.w.runner.restore()
    await x.crashes(WORKER_CRASH_LOOP.count - 1)
    await x.message()
    expect(x.w.runner.stateOf('trip')).toBe('running')
    await x.control('restart')
    x.sdk.last().exit(1)
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('parked')
    expect(x.saved().restarts).toHaveLength(1)
  })
})

describe('what does not clear a crash loop', () => {
  it('messages, however many', async () => {
    const x = await looped()
    for (let i = 0; i < 3; i++) await x.message()
    expect(x.sdk.children.length).toBe(x.before)
    expect(x.saved().restarts).toHaveLength(WORKER_CRASH_LOOP.count)
  })

  it('Talos’s own restart (after a sign-in) and its own resume', async () => {
    const x = await looped()
    expect(await x.w.runner.restart('trip', false)).toBe('failed')
    expect(await x.w.runner.notify('trip', 'resume')).toBe('failed')
    expect(x.sdk.children.length).toBe(x.before)
    expect(x.saved().restarts).toHaveLength(WORKER_CRASH_LOOP.count)
  })

  it.each([...ACTIONS])('a %s wake whose reason is not a control', async (action) => {
    const x = await looped()
    await x.control(action, { reason: 'message' })
    expect(x.sdk.children.length).toBe(x.before)
    expect(x.saved().restarts).toHaveLength(WORKER_CRASH_LOOP.count)
  })

  it('a fresh start refused because a turn is running', async () => {
    const x = rig()
    await x.w.runner.restore()
    await x.crashes(2)
    await x.message()
    await x.control('fresh')
    expect(x.w.runner.stateOf('trip')).toBe('running')
    expect(x.saved().restarts).toHaveLength(2)
  })
})
