// The idle director on a fake clock: the three-minute rule, the races around it, and what it never does. Nothing here waits.
import { describe, expect, it } from 'vitest'
import { type Cover, type DirectorDeps, IDLE_DELAY_MS, IdleDirector } from '../../src/features/look/idle/director.ts'

const MIN = 60_000

function make(over: Partial<DirectorDeps> = {}) {
  let t = 0
  const timers: Array<{ at: number; fn: () => void; id: number }> = []
  let next = 1
  const log: string[] = []
  const state = {
    allowed: true,
    blocked: false,
    ok: true,
    covers: 0,
    ends: 0,
    prepares: 0,
    release: null as null | (() => void),
  }
  const deps: DirectorDeps = {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = next++
      timers.push({ at: t + ms, fn, id })
      return id
    },
    clearTimeout: (h) => {
      const i = timers.findIndex((x) => x.id === h)
      if (i >= 0) timers.splice(i, 1)
    },
    delayMs: IDLE_DELAY_MS,
    allowed: () => state.allowed,
    blocked: () => state.blocked,
    prepare: () => {
      state.prepares++
      return new Promise<boolean>((res) => {
        state.release = () => res(state.ok)
      })
    },
    cover: (): Cover => {
      state.covers++
      return { end: () => void state.ends++ }
    },
    onState: (s) => log.push(s),
    ...over,
  }
  const d = new IdleDirector(deps)
  /** moves the clock, firing timers in order */
  const advance = async (ms: number) => {
    const end = t + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const first = timers[0]
      if (!first || first.at > end) break
      timers.shift()
      t = first.at
      first.fn()
      await Promise.resolve()
    }
    t = end
    await Promise.resolve()
  }
  /** lets the preparation finish (the renderer was ready or came ready) */
  const ready = async () => {
    state.release?.()
    state.release = null
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }
  return { d, state, advance, ready, log, now: () => t }
}

describe('the three-minute rule', () => {
  it('is three minutes', () => expect(IDLE_DELAY_MS).toBe(3 * MIN))

  it('covers after three quiet minutes, not before', async () => {
    const m = make()
    m.d.sync()
    expect(m.d.state).toBe('waiting')
    await m.advance(3 * MIN - 1)
    expect(m.d.state).toBe('waiting')
    await m.advance(1)
    expect(m.d.state).toBe('preparing')
    await m.ready()
    expect(m.d.state).toBe('covered')
    expect(m.state.covers).toBe(1)
  })

  it('owner input counts again from the input, however late in the wait', async () => {
    const m = make()
    m.d.sync()
    await m.advance(2 * MIN + 59_000)
    m.d.input()
    await m.advance(3 * MIN - 1)
    expect(m.d.state).toBe('waiting')
    await m.advance(1)
    expect(m.d.state).toBe('preparing')
  })

  it('a thousand keystrokes make one timer, not a thousand', async () => {
    const m = make()
    m.d.sync()
    for (let i = 0; i < 1000; i++) m.d.input()
    await m.advance(3 * MIN)
    expect(m.d.state).toBe('preparing')
    expect(m.state.prepares).toBe(1)
  })

  it('an input in the very tick the timer fires wins: no cover', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN - 1)
    m.d.input() // 1 ms before the timer
    await m.advance(1)
    expect(m.d.state).toBe('waiting')
    expect(m.state.prepares).toBe(0)
  })
})

describe('waking', () => {
  it('takes the scene down at once and starts a fresh countdown', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN)
    await m.ready()
    expect(m.d.state).toBe('covered')
    m.d.input()
    expect(m.state.ends).toBe(1)
    expect(m.d.state).toBe('waiting')
    await m.advance(3 * MIN - 1)
    expect(m.d.state).toBe('waiting')
    await m.advance(1)
    expect(m.d.state).toBe('preparing')
  })

  it('a wake while the renderer is still being made ready abandons the cover, even when it then finishes', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN)
    expect(m.d.state).toBe('preparing')
    m.d.wake() // a navigation, a dialog, news
    await m.ready() // the cold renderer comes ready afterwards
    expect(m.state.covers).toBe(0)
    expect(m.d.state).toBe('waiting')
  })

  it('a wake and a second cover do not leak the first preparation into the second', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN)
    const first = m.state.release
    m.d.wake()
    await m.advance(3 * MIN)
    expect(m.state.prepares).toBe(2)
    first?.() // the first, stale, answer arrives now
    await Promise.resolve()
    await Promise.resolve()
    expect(m.state.covers).toBe(0)
    await m.ready()
    expect(m.state.covers).toBe(1)
  })

  it('looks again before covering: news or a dialog that came meanwhile postpones it by a full countdown', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN)
    m.state.blocked = true
    await m.ready()
    expect(m.state.covers).toBe(0)
    expect(m.d.state).toBe('waiting')
    m.state.blocked = false
    await m.advance(3 * MIN - 1)
    expect(m.d.state).toBe('waiting')
    await m.advance(1)
    await m.ready()
    expect(m.state.covers).toBe(1)
  })

  it('a device with no 3D tries again after another quiet spell, and never covers', async () => {
    const m = make()
    m.state.ok = false
    m.d.sync()
    await m.advance(3 * MIN)
    await m.ready()
    expect(m.state.covers).toBe(0)
    expect(m.d.state).toBe('waiting')
  })

  it('a cover that finds the page changed (null) starts over instead of claiming to be covered', async () => {
    const m = make({ cover: () => null })
    m.d.sync()
    await m.advance(3 * MIN)
    await m.ready()
    expect(m.d.state).toBe('waiting')
  })
})

describe('where it never plays', () => {
  it('does not start when not allowed (Plain, reduced motion, a hidden page, another screen)', async () => {
    const m = make()
    m.state.allowed = false
    m.d.sync()
    expect(m.d.state).toBe('off')
    await m.advance(10 * MIN)
    expect(m.state.prepares).toBe(0)
  })

  it('goes off, taking a showing scene down, the moment it is no longer allowed', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN)
    await m.ready()
    m.state.allowed = false // the page hid, or the owner chose Plain
    m.d.sync()
    expect(m.state.ends).toBe(1)
    expect(m.d.state).toBe('off')
  })

  it('stops a preparation when it is no longer allowed, and covers nothing afterwards', async () => {
    const m = make()
    m.d.sync()
    await m.advance(3 * MIN)
    m.state.allowed = false
    m.d.sync()
    await m.ready()
    expect(m.state.covers).toBe(0)
    expect(m.d.state).toBe('off')
  })

  it('counts a fresh three minutes when it becomes allowed again (visible again)', async () => {
    const m = make()
    m.state.allowed = false
    m.d.sync()
    await m.advance(10 * MIN)
    m.state.allowed = true
    m.d.sync()
    await m.advance(3 * MIN - 1)
    expect(m.d.state).toBe('waiting')
    await m.advance(1)
    expect(m.d.state).toBe('preparing')
  })

  it('a wake while off starts counting if it is allowed now (arriving on Home)', async () => {
    const m = make()
    m.state.allowed = false
    m.d.sync()
    m.state.allowed = true
    m.d.wake()
    expect(m.d.state).toBe('waiting')
  })

  it('a disposed director does nothing more', async () => {
    const m = make()
    m.d.sync()
    m.d.dispose()
    await m.advance(10 * MIN)
    m.d.input()
    m.d.sync()
    expect(m.state.prepares).toBe(0)
    expect(m.d.state).toBe('off')
  })
})
