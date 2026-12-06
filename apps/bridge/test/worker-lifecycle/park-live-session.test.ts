// BSUP-6 (docs/linux/PARKED.md): a park keeps the conversation the pane runs NOW, not the id the session was launched with. An
// owner's /clear or /resume in the pane moves the live conversation off the launch's id; resuming the launch's id would bring
// back a stale one. Plain bun tests on the lifecycle harness (no golden traces: these are not the old engine's scenarios).
import { afterEach, describe, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import { workersJsonPath } from '../../src/worker/files.ts'
import { cleanupHomes, live, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(discardTraces)
afterEach(cleanupHomes)

const LIVE_ID = '11111111-2222-4333-8444-555555555555'

describe('a park keeps the pane’s live conversation (BSUP-6)', () => {
  it('park, then resume: the next start resumes the live id, not the launch’s', async () => {
    const asked: number[] = []
    const x = setup({
      saved: () => true,
      liveSessionId: async (pid) => {
        asked.push(pid)
        return LIVE_ID
      },
    })
    await live(x)
    const launched = x.plans.at(-1)?.sessionId
    expect(launched).toBeDefined()
    expect(launched).not.toBe(LIVE_ID)
    await x.m.park('trip', 'owner')
    await x.tick(2)
    expect(asked).toEqual([x.host().pid])
    expect(x.host().signals).toContain('SIGTERM')
    x.host().exit(0)
    await x.tick(2)
    expect(x.m.state('trip')).toBe('parked')
    expect(x.m.entry('trip')).toMatchObject({ session_id: LIVE_ID })
    expect(x.m.entry('trip')?.previous_ids).toContain(launched as string)
    await x.m.start('trip')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: LIVE_ID, resume: true })
  })
  it('the live id is kept BEFORE the signal: the pane’s pid answers only while it lives', async () => {
    const order: string[] = []
    const x = setup({
      liveSessionId: async () => {
        order.push(`asked, signals so far: ${x.host().signals.length}`)
        return LIVE_ID
      },
    })
    await live(x)
    await x.m.park('trip', 'owner')
    await x.tick(2)
    expect(order).toEqual(['asked, signals so far: 0'])
    expect(x.host().signals).toEqual(['SIGTERM'])
  })
  it('a pane that cannot be asked, or answers with no UUID, parks on the launch’s id as before', async () => {
    for (const answer of [null, 'not-a-uuid', 'THROW'] as const) {
      const x = setup({
        liveSessionId: async () => {
          if (answer === 'THROW') throw new Error('claude agents timed out')
          return answer
        },
      })
      await live(x)
      const launched = x.m.entry('trip')?.session_id
      await x.m.park('trip', 'owner')
      await x.tick(2)
      expect(x.host().signals).toEqual(['SIGTERM'])
      expect(x.m.entry('trip')?.session_id).toBe(launched as string)
    }
  })
  it('a stop (off) does not ask: only a park keeps a conversation for a resume', async () => {
    let asks = 0
    const x = setup({
      liveSessionId: async () => {
        asks++
        return LIVE_ID
      },
    })
    await live(x)
    await x.m.stop('trip')
    await x.tick(2)
    expect(asks).toBe(0)
  })

  // Review R1-1: the grace before SIGKILL runs from the SIGTERM, not from the ask for the live id
  it('a slow read does not eat the grace: the SIGKILL comes park_grace_s after the SIGTERM (R1-1)', async () => {
    let answer: (v: string | null) => void = () => {}
    const x = setup({ liveSessionId: () => new Promise((r) => (answer = r)) })
    await live(x)
    await x.m.park('trip', 'owner')
    await x.tick(3)
    expect(x.host().signals).toEqual([]) // still asking
    answer(LIVE_ID)
    await x.tick(1)
    expect(x.host().signals).toEqual(['SIGTERM'])
    await x.tick(3) // 7 s since the ask, 3 s since the SIGTERM
    expect(x.host().signals).toEqual(['SIGTERM'])
    await x.tick(2)
    expect(x.host().signals).toContain('SIGKILL')
  })
  it('one park’s read never delays another’s: the second is signalled while the first is still asking (R1-1)', async () => {
    const other = { ...TRIP, id: 'second', cwd: '/home/alex/second' }
    let asks = 0
    const x = setup({
      threads: [TRIP, other],
      maxLive: () => 4,
      liveSessionId: () => (++asks === 1 ? new Promise(() => {}) : Promise.resolve(LIVE_ID)),
    })
    await live(x)
    await live(x, 'second')
    await x.m.park('trip', 'owner')
    await x.m.park('second', 'owner')
    await x.tick(1)
    expect(x.hosts.get('second')?.signals).toEqual(['SIGTERM'])
    expect(x.hosts.get('trip')?.signals).toEqual([])
  })
  // Review R1-2: a read that never settles parks anyway after 5 s
  it('a read that never settles: the park goes ahead after 5 s, on the launch’s id (R1-2)', async () => {
    const x = setup({ liveSessionId: () => new Promise(() => {}) })
    await live(x)
    const launched = x.m.entry('trip')?.session_id
    await x.m.park('trip', 'owner')
    await x.tick(4)
    expect(x.host().signals).toEqual([])
    await x.tick(1)
    expect(x.host().signals).toEqual(['SIGTERM'])
    x.host().exit(0)
    await x.tick(2)
    expect(x.m.state('trip')).toBe('parked')
    expect(x.m.entry('trip')?.session_id).toBe(launched as string)
  })
  // Review R1-3: a pane adopted after a supervisor restart has no launch env of ours, and is asked all the same
  it('a pane adopted after a supervisor restart is asked too: park, then resume uses the live id (R1-3)', async () => {
    const x = setup({ saved: () => true, liveSessionId: async () => LIVE_ID })
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: {
          trip: {
            state: 'live',
            session_id: '11111111-2222-3333-4444-999999999999',
            tmux: 't-trip',
            pane_pid: 5001,
            cwd: '/home/alex/trip',
          },
        },
      }),
    )
    const h = new FakeHost(() => 5001)
    h.pid = 5001
    h.running = true
    x.hosts.set('trip', h)
    await x.tick(2)
    expect(x.m.state('trip')).toBe('live')
    await x.m.park('trip', 'owner')
    await x.tick(2)
    expect(h.signals).toEqual(['SIGTERM'])
    h.exit(0)
    await x.tick(2)
    expect(x.m.entry('trip')?.session_id).toBe(LIVE_ID)
    await x.m.start('trip')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: LIVE_ID, resume: true })
  })
})
