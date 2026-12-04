// What holds or allows the idle park beyond the clock: the owner's unsent draft, and a footer that repaints (scan C).
import { afterEach, describe, expect, it } from 'bun:test'
import { WORKER_TIMING, type WorkerThread } from '@talos-app/protocol'
import { engineOf } from '../../src/worker-lifecycle/testing.ts'
import { cleanupHomes, live, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(cleanupHomes)
afterEach(discardTraces) // these scenarios have no golden trace

const QUICK: WorkerThread = { ...TRIP, idleParkMin: 5 }
const LIMIT = 5 * 60

describe('the owner’s unsent draft and the idle park', () => {
  it('a draft in the input box holds the park: no SIGTERM, the thread stays alive', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    x.host().box = 'half a message'
    await x.tick()
    await x.tick(LIMIT + 60) // the draft's keys are long past the idle limit
    await x.tick()
    await x.tick()
    expect([x.m.state('trip'), x.host().signals]).toEqual(['live', []])
  })
  it('with no draft the same thread parks', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    await x.tick(LIMIT + 60)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
    expect(x.host().signals).toContain('SIGTERM')
  })
  it('once the draft is gone the park goes ahead', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    x.host().box = 'half a message'
    await x.tick()
    await x.tick(LIMIT + 60)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    x.host().box = ''
    await x.tick() // the cleared box is a change on the screen: the clock starts again from it
    await x.tick(LIMIT + 60)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
})

describe('a footer that repaints and the idle park', () => {
  it('output every second from a repainting status line, no turn: the thread parks', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    for (let i = 0; i < LIMIT + 90; i++) {
      x.host().status = `ctx ${i}%`
      x.host().output = x.wall() // tmux's window_activity moves with every repaint
      await x.tick()
    }
    expect(x.m.state('trip')).toBe('parking')
  })
  it.each([2, 5, 10])('a repaint every %i s with no turn: the thread parks', async (period) => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    for (let i = 0; i < LIMIT + 90; i++) {
      if (i % period === 0) {
        x.host().status = `ctx ${i}%`
        x.host().output = x.wall()
      }
      await x.tick()
    }
    expect(x.m.state('trip')).toBe('parking')
  })
  it('output newer than the one a footer-only look saw counts as busy, between ticks too', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    x.host().status = 'ctx 1%'
    x.host().output = x.wall()
    await x.tick() // a footer-only look: that output time is a repaint
    const w = x.m.workers.get('trip')
    if (!w) throw new Error('no worker')
    const slots = engineOf(x.lifecycle).slots
    expect(await slots.isBusy(w)).toBe(false)
    // a turn starts after that look: its first output is newer than the one the look matched
    x.host().output = x.wall() + 1000
    expect(await slots.isBusy(w)).toBe(true)
  })
  it('a real turn (the screen above the box changing with the output) is still busy', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    for (let i = 0; i < LIMIT + 90; i++) {
      x.host().history = `working ${i}`
      x.host().output = x.wall()
      await x.tick()
    }
    expect(x.m.state('trip')).toBe('busy')
    // the turn ends: the output stops and the busy window passes
    await x.tick(WORKER_TIMING.busy_window_s + 1)
    await x.tick()
    await x.tick(LIMIT + 60)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
})
