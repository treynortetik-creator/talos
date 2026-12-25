// Room under the live cap for an SDK session (src/sdk-thread/cap-room.ts): a session whose child still runs background work is never the
// one parked (the start goes over the limit, as the pane engine's planStart does), and a message that must wait says for whom.
// Real runner as the supervisor builds it (wiring.ts), the fake SDK query and a clock moved by hand.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CAP_HOLD_MS } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { busyLine } from '../../src/supervisor/bg-work.ts'

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const MIN = 60_000

async function rig(o: { maxLive: number; names?: Record<string, string>; elsewhere?: () => number }) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-caproom-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  const audits: string[] = []
  const posts: Array<[string, string]> = []
  const threads = ['a', 'b', 'c', 'd'].map((id) => ({
    ...FAKE_THREAD,
    id,
    cwd: `/nohome/alex/${id}`,
    runtime: 'sdk' as const,
    idleParkMin: 30,
    ...(o.names?.[id] ? { name: o.names[id] } : {}),
  }))
  let ids = 0
  const w = createSdkRunner({
    home,
    threads: () => threads,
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
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    maxLive: () => o.maxLive,
    liveElsewhere: o.elsewhere ?? (() => 0),
    audit: (e) => void audits.push(e),
    post: async (t, text) => {
      posts.push([t, text])
      return 'sent'
    },
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  await w.runner.restore()
  const child = (id: string) => {
    const c = sdk.children.filter((x) => x.options.cwd === `/nohome/alex/${id}`).at(-1)
    if (!c) throw new Error(`no child for ${id}`)
    return c
  }
  const wake = async (id: string) => {
    const r = await w.runner.notify(id)
    await flush()
    return r
  }
  const tasks = async (id: string, ...t: string[]) => {
    child(id).say({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: t.map((task_id) => ({ task_id, task_type: 'local_agent', description: 'a background agent' })),
    } as never)
    await flush()
  }
  /** The turn Claude starts by itself to report what its agents did. */
  const report = async (id: string) => {
    child(id).say({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    } as never)
    await flush()
    expect(w.runner.stateOf(id)).toBe('running')
  }
  const endTurn = async (id: string) => {
    child(id).finishTurn()
    await flush()
    expect(w.runner.stateOf(id)).toBe('idle')
  }
  const pass = async (ms: number) => {
    clock.advance(ms)
    await flush()
  }
  /** A thread whose turn ended with background agents still running. */
  const working = async (id: string) => {
    await wake(id)
    await tasks(id, `${id}-1`)
    await endTurn(id)
  }
  const told = (id: string) => posts.filter(([t]) => t === id).map(([, x]) => x)
  return {
    w,
    audits,
    posts,
    wake,
    tasks,
    report,
    endTurn,
    pass,
    working,
    told,
    state: (id: string) => w.runner.stateOf(id),
  }
}

describe('a session with background agents still running is never parked for the cap', () => {
  it('two threads with background agents do not park each other: the new start goes over the limit, and says so once', async () => {
    const x = await rig({ maxLive: 1 })
    await x.working('a')
    expect(await x.wake('b')).toBe('started')
    expect(x.state('a')).toBe('idle') // its agents run on
    expect(x.state('b')).toBe('running')
    expect(x.audits).toContain('sdk_start_over_limit')
    expect(x.told('b')).toEqual([busyLine])
    // and writing to the first again parks nobody either
    await x.tasks('b', 'b-1')
    await x.endTurn('b')
    expect(await x.wake('a')).toBe('delivered')
    expect(x.state('b')).toBe('idle')
  })
})

describe('a session is parked only when that makes room', () => {
  it('over the limit, with the others in a turn: the quiet one is left alone and the message waits', async () => {
    const x = await rig({ maxLive: 2 })
    await x.working('a')
    await x.working('b')
    await x.wake('c')
    await x.endTurn('c')
    await x.wake('a')
    await x.wake('b')
    expect(await x.wake('d')).toBe('held')
    expect(x.state('c')).toBe('idle')
    expect(x.told('d')[0]).toStartWith('This thread is waiting for room: ')
  })
})

describe('agents that have just ended: their report is not lost', () => {
  it('the session is kept for a moment, though it was quiet the longest', async () => {
    const x = await rig({ maxLive: 2 })
    await x.working('a')
    await x.pass(20 * MIN)
    await x.wake('b')
    await x.endTurn('b')
    await x.pass(6 * MIN)
    await x.tasks('a') // the last agent ends; the turn that reports it has not begun
    await x.wake('c')
    expect(x.state('a')).toBe('idle')
    expect(x.state('b')).toBe('parked')
    await x.report('a')
    expect(x.state('a')).toBe('running')
  })
})

describe('a message that must wait for room says so', () => {
  it('names the thread that is running, once per wait', async () => {
    const x = await rig({ maxLive: 1, names: { a: 'Trip plans' } })
    await x.wake('a')
    expect(await x.wake('b')).toBe('held')
    await x.pass(30_000) // the start is tried again
    await x.pass(30_000)
    expect(x.told('b')).toEqual([
      'This thread is waiting for room: "Trip plans" is still running, and the limit is 1 at a time. Talos keeps trying to start it for up to 2 minutes.',
    ])
    expect(CAP_HOLD_MS).toBe(2 * MIN)
    await x.endTurn('a')
    await x.pass(30_000)
    expect(x.state('b')).toBe('running')
  })
})
