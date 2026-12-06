// The live tail's timer (features/curtain/tail.ts): polls every interval, one at a time, stops when the sheet closes or the tab is hidden,
// and asks at once when the tab is shown again. A fake timer and a fake visibility stand in for the page.
import { describe, expect, it } from 'vitest'
import { createTail } from '../../src/features/curtain/tail.ts'

function world() {
  let hidden = false
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let n = 0
  const listeners = new Set<() => void>()
  const w = {
    ticks: 0,
    release: [] as Array<() => void>,
    hold: false,
    throwNext: false,
    deps: {
      intervalMs: 2000,
      hidden: () => hidden,
      setTimeout: (fn: () => void, ms: number) => {
        timers.set(++n, { fn, ms })
        return n
      },
      clearTimeout: (h: unknown) => void timers.delete(h as number),
      onVisibility: (cb: () => void) => {
        listeners.add(cb)
        return () => void listeners.delete(cb)
      },
      tick: async () => {
        w.ticks++
        if (w.throwNext) {
          w.throwNext = false
          throw new Error('offline')
        }
        if (w.hold) await new Promise<void>((r) => w.release.push(r))
      },
    },
    setHidden(v: boolean) {
      hidden = v
      for (const l of [...listeners]) l()
    },
    pending: () => [...timers.values()],
    /** Runs the one waiting timer and lets its tick finish. */
    async fire() {
      const [id, t] = [...timers.entries()][0] ?? []
      if (id === undefined || !t) throw new Error('no timer waiting')
      timers.delete(id)
      t.fn()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    },
    listeners: () => listeners.size,
  }
  return w
}

describe('the live tail', () => {
  it('waits the interval, polls, and arms the next one after the poll ends', async () => {
    const w = world()
    const tail = createTail(w.deps)
    tail.start()
    expect(w.pending().map((t) => t.ms)).toEqual([2000])
    expect(w.ticks).toBe(0)
    await w.fire()
    expect(w.ticks).toBe(1)
    expect(w.pending().map((t) => t.ms)).toEqual([2000])
    tail.stop()
  })

  it('a poll that throws does not end the tail', async () => {
    const w = world()
    const tail = createTail(w.deps)
    tail.start()
    w.throwNext = true
    await w.fire()
    expect(w.pending()).toHaveLength(1)
    await w.fire()
    expect(w.ticks).toBe(2)
    tail.stop()
  })

  it('never has two polls in flight: the next timer is armed only once the slow one ends', async () => {
    const w = world()
    w.hold = true
    const tail = createTail(w.deps)
    tail.start()
    await w.fire()
    expect(w.ticks).toBe(1)
    expect(w.pending()).toHaveLength(0)
    w.release.shift()?.()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(w.pending()).toHaveLength(1)
    tail.stop()
  })

  it('a hidden tab stops the timer; showing it again polls at once, without waiting the interval', async () => {
    const w = world()
    const tail = createTail(w.deps)
    tail.start()
    w.setHidden(true)
    expect(w.pending()).toHaveLength(0)
    w.setHidden(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(w.ticks).toBe(1)
    expect(w.pending()).toHaveLength(1)
    tail.stop()
  })

  it('a poll that was in flight when the tab hid does not arm another timer', async () => {
    const w = world()
    w.hold = true
    const tail = createTail(w.deps)
    tail.start()
    await w.fire()
    w.setHidden(true)
    w.release.shift()?.()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(w.pending()).toHaveLength(0)
    tail.stop()
  })

  it('stop ends it for good: no timer, no listener, and a poll still in flight arms nothing', async () => {
    const w = world()
    w.hold = true
    const tail = createTail(w.deps)
    tail.start()
    await w.fire()
    tail.stop()
    expect(w.listeners()).toBe(0)
    w.release.shift()?.()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(w.pending()).toHaveLength(0)
    w.setHidden(true)
    w.setHidden(false)
    expect(w.ticks).toBe(1)
  })

  it('start twice is one tail', () => {
    const w = world()
    const tail = createTail(w.deps)
    tail.start()
    tail.start()
    expect(w.pending()).toHaveLength(1)
    expect(w.listeners()).toBe(1)
    tail.stop()
  })
})
