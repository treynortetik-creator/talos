// The races at a runtime switch the review found (RF, N1 and N2), with the real lifecycle on fake panes and the real runner on a fake
// query on one home. N1: the runner's retry lands after the pane has exited but before its session id is handed over (a fresh
// conversation, or a second process), and the supervisor restarts with a pane still running before the pane engine's first look.
// N2: a message that is owed when a thread switches, in either direction, is carried to the new side, never answered by Main.
import { afterEach, describe, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { FakeWorkerHost, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { workersJsonPath } from '../../src/worker/files.ts'
import { giveSession, peekHandoff, takeHandoff } from '../../src/worker-lifecycle/index.ts'
import { NOTHING_OWED, owe } from '../../src/worker-lifecycle/owed-pointer.ts'
import { inspect } from '../../src/worker-lifecycle/testing.ts'
import { cleanupHomes, live } from '../worker-lifecycle/harness.ts'
import { discardTraces } from '../worker-lifecycle/trace.ts'
import { hostPart } from './host-part.ts'
import { settle, world } from './switch-world.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

const content = (m: unknown) => (m as { message: { content: string } }).message.content

describe('N1: the runner’s retry never lands in the gap after the pane ends', () => {
  // the lifecycle's pass and the runner's 2 s retry are on separate clocks: try every order of them after the pane exits
  for (const passesBefore of [0, 1, 2, 3])
    it(`a busy switch, with ${passesBefore} pass(es) between the pane’s exit and the retry: the same conversation, one session`, async () => {
      const w = world()
      await live(w.x)
      const id = w.x.m.entry('trip')?.session_id as string
      w.flip('sdk')
      expect(await w.runner.notify('trip')).toBe('held')
      await w.x.tick() // the pane is asked to end after its turn
      w.x.host().exit(0)
      await settle() // the exit is handled; no pass has handed the thread over yet
      for (let i = 0; i < passesBefore; i++) await w.x.tick()
      w.clock.advance(2_000) // the runner's retry fires
      await settle()
      expect(w.running()).toBeLessThanOrEqual(1)
      expect(w.plans.every((p) => p.sessionId === id && p.resume)).toBe(true) // never a fresh conversation
      for (let i = 0; i < 3; i++) {
        await w.x.tick()
        w.clock.advance(2_000)
        await settle()
        expect(w.running()).toBeLessThanOrEqual(1)
      }
      expect(w.sdk.children.length).toBe(1)
      expect(w.plans).toEqual([{ sessionId: id, resume: true }])
      expect(content(w.sdk.last().inputs[0])).toBe(WORKER_POINTER_TEXT)
    })

  it('a supervisor restarted with a pane still running holds the thread from the first moment, before the pane engine has looked', async () => {
    const w = world()
    w.flip('sdk')
    const S = '11111111-2222-3333-4444-999999999999'
    writeFileSync(
      workersJsonPath(w.x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: { trip: { state: 'live', session_id: S, tmux: 't-trip', pane_pid: 5001, cwd: '/home/alex/trip' } },
      }),
    )
    const host = new FakeWorkerHost(() => 5001) // the pane the last supervisor left
    host.pid = 5001
    host.running = true
    w.x.hosts.set('trip', host)
    // no pass has run: the old pane may be running, so the lifecycle holds every thread, and the runner starts nothing
    expect(w.x.lifecycle.holds('trip')).toBe(true)
    expect(await w.runner.notify('trip')).toBe('held')
    expect(w.sdk.children.length).toBe(0)
    await w.x.tick() // the first pass adopts it (and ends it: the thread is the SDK's)
    expect(w.x.lifecycle.holds('trip')).toBe(true)
    w.clock.advance(2_000)
    await settle()
    expect(w.sdk.children.length).toBe(0)
    host.exit(0)
    await w.x.tick()
    await w.x.tick()
    expect(w.x.lifecycle.holds('trip')).toBe(false)
    w.clock.advance(2_000)
    await settle()
    expect(w.sdk.children.length).toBe(1)
    expect(w.plans).toEqual([{ sessionId: S, resume: true }])
  })

  it('holds a thread that never had a pane only until the first look, not for ever', async () => {
    const w = world()
    expect(w.x.lifecycle.holds('trip')).toBe(true)
    await w.x.tick()
    expect(w.x.lifecycle.holds('trip')).toBe(false)
  })
})

describe('N2: a message owed at a switch is carried to the new side', () => {
  it('sdk to cli: the pointer owed when the SDK session ends starts a pane for it (Main never answers it)', async () => {
    const w = world()
    w.flip('sdk')
    await w.x.tick() // the pane engine has looked: no pane is left from before
    await w.runner.notify('trip')
    await settle()
    expect(await w.runner.notify('trip')).toBe('delivered') // a second message during the turn: steered in
    expect(await w.runner.notify('trip')).toBe('delivered') // a third, while the steer is in flight: owed
    w.flip('cli')
    await w.runner.switchOut('trip') // a turn is running: the session ends after it
    w.sdk.last().finishTurn() // the steer is not folded in: its own turn follows, the result is held
    await settle()
    w.sdk.last().finishTurn() // the steer's turn is answered; the third message is still owed
    await settle()
    await w.runner.switchOut('trip')
    expect(w.runner.owns('trip')).toBe(false)
    expect(peekHandoff(w.x.home, 'trip')?.owed).toBe(true)
    for (let i = 0; i < 5; i++) await w.x.tick()
    expect(w.x.hosts.get('trip')?.launches.length ?? 0).toBe(1)
    expect(peekHandoff(w.x.home, 'trip')).toBeNull()
    expect(inspect(w.x.lifecycle, 'trip')?.owed.pending).toBe(true) // typed into the pane once it is up
  })

  it('cli to sdk: the pointer owed on the pane when it ends is delivered by the SDK session (Main never answers it)', async () => {
    const w = world()
    await live(w.x)
    const id = w.x.m.entry('trip')?.session_id as string
    w.x.host().box = 'a draft in the box' // the pointer cannot be typed: it stays owed
    const pane = inspect(w.x.lifecycle, 'trip')
    if (pane) pane.owed = owe(NOTHING_OWED, { cold: false, nowMs: w.x.wall(), wakeAtMs: null })
    w.flip('sdk')
    await w.x.tick()
    w.x.host().exit(0)
    for (let i = 0; i < 3; i++) await w.x.tick()
    expect(peekHandoff(w.x.home, 'trip')).toEqual({ sessionId: id, owed: true })
    await w.runner.acceptHandoff('trip') // the runner's tick does this each pass: no message has to come
    await settle()
    expect(w.sdk.children.length).toBe(1)
    expect(w.plans).toEqual([{ sessionId: id, resume: true }])
    expect(w.sdk.last().inputs.length).toBe(1)
    expect(content(w.sdk.last().inputs[0])).toBe(WORKER_POINTER_TEXT)
    expect(w.running()).toBe(1)
  })
})

describe('F-1 and F-2: a thread flipped to sdk after its pane parked keeps its conversation', () => {
  /** A pane that was up, parked and ended, in a world where the pane engine has not looked at the flip yet. */
  async function parkedPane() {
    const w = world(true)
    await live(w.x)
    const id = w.x.m.entry('trip')?.session_id as string
    await w.x.m.park('trip')
    for (let i = 0; i < 3; i++) await w.x.tick()
    w.x.host().exit(0)
    for (let i = 0; i < 3; i++) await w.x.tick()
    return { w, id }
  }

  it('a message right after the flip, before the pane engine’s next pass, waits for the hand-over (the same conversation, never a new one)', async () => {
    const { w, id } = await parkedPane()
    w.flip('sdk') // the runner sees it at once; the pane engine only at its next pass
    expect(w.x.lifecycle.holds('trip')).toBe(true) // the engine still has a worker for the thread: the hand-over is not done
    expect(await w.runner.notify('trip')).toBe('held')
    expect(w.sdk.children.length).toBe(0)
    await w.x.tick() // the pass hands the id over
    w.clock.advance(2_000)
    await settle()
    expect(w.plans).toEqual([{ sessionId: id, resume: true }])
    // the id the running session has is not overwritten by a hand-over that arrives late
    for (let i = 0; i < 3; i++) {
      await w.x.tick()
      await w.runner.acceptHandoff('trip')
    }
    expect(w.runner.entryOf('trip')?.session_id).toBe(id)
  })

  it('a hand-over that arrives while the session runs is left alone: it never replaces the running session’s id', async () => {
    const w = world()
    w.flip('sdk')
    await w.x.tick()
    await w.runner.notify('trip')
    await settle()
    const mine = w.runner.entryOf('trip')?.session_id
    giveSession(w.x.home, 'trip', 'cccccccc-0000-4000-8000-000000000003', true) // a late file
    await w.runner.acceptHandoff('trip')
    expect(w.runner.entryOf('trip')?.session_id).toBe(mine)
  })

  it('a hand-over with nothing owed is saved when it is taken: a supervisor restart before the next message resumes the same conversation', async () => {
    const { w, id } = await parkedPane()
    w.flip('sdk')
    for (let i = 0; i < 2; i++) await w.x.tick() // handed over: the file has the id, nothing owed
    expect(peekHandoff(w.x.home, 'trip')).toEqual({ sessionId: id, owed: false })
    await w.runner.acceptHandoff('trip') // the tick does this every second
    expect(peekHandoff(w.x.home, 'trip')).toBeNull()
    // the supervisor restarts: a new runner on the same home
    const sdk2 = fakeSdkQuery()
    const plans2: Array<{ sessionId: string; resume: boolean }> = []
    const r2 = new SdkThreadRunner({
      clock: fakeClock(),
      queryFn: sdk2.queryFn as unknown as SdkQueryFn,
      threads: () => [w.thread()],
      runtime: () => w.thread().runtime ?? 'cli',
      plan: (r) => {
        plans2.push({ sessionId: r.sessionId, resume: r.resume })
        return {
          launch: { session: `t-${r.thread.id}`, argv: ['/usr/bin/claude'], cwd: r.thread.cwd, env: { ...r.baseEnv } },
          settingsJSON: '{}',
          cwd: r.thread.cwd,
        }
      },
      ...hostPart(),
      loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
      sessionSaved: () => true,
      newSessionId: () => 'bbbbbbbb-0000-4000-8000-000000000002',
      nonce: () => 'ab'.repeat(16),
      paneHolds: () => false,
      handoff: {
        peek: (id) => peekHandoff(w.x.home, id),
        take: (i) => takeHandoff(w.x.home, i),
        give: (i, s, o) => giveSession(w.x.home, i, s, o),
      },
      store: fileSdkStore(w.x.home),
      audit: () => {},
      options: { realFile: (p) => p },
    })
    await r2.restore()
    await r2.notify('trip')
    await settle()
    expect(plans2).toEqual([{ sessionId: id, resume: true }])
  })
})
