// The input queue (features/browser/input.ts): order, n, at most once, the 50 a second cap, rate_limited, move and wheel coalescing, and what is Not
// sent. The clock is a variable the test moves; a timer is a function the test calls.
import { BROWSER_INPUT_PER_S, BROWSER_WHEEL_MAX } from '@talos-app/protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  BROWSER_PAGE_INPUT_PER_S,
  BrowserInput,
  type BrowserInputState,
  INPUT_QUEUE_MAX,
  RATE_PAUSE_MS,
  RATE_ROUNDS_MAX,
} from '../../src/features/browser/input.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'

let now = 0
let timers: Array<{ at: number; fn: () => void }> = []
let sent: Array<{ n: number; ev: BrowserEv }> = []
let states: BrowserInputState[] = []
let broken: string[] = []
/** Each send waits for the test to settle it (so one frame in flight can be seen). */
let settle: Array<{ ok: () => void; no: () => void }> = []
/** The error naming a frame, which the socket hands over whenever it comes, in the order the frames went. */
let refusals: Array<(code: string) => void> = []
let auto = true
const click = (x: number): BrowserEv => ({ type: 'click', x, y: 0, button: 'left', count: 1 })

function make(perSecond?: number, startNotSent = 0) {
  return new BrowserInput(
    {
      send: (n, ev, hooks) => {
        const go = () => {
          if (hooks.cancelled?.()) return
          sent.push({ n, ev })
          refusals.push((code) => hooks.refused(code, n))
        }
        if (auto) {
          go()
          return Promise.resolve()
        }
        return new Promise<void>((resolve, reject) =>
          settle.push({
            ok: () => {
              go()
              resolve()
            },
            no: () => reject(new Error('offline')),
          }),
        )
      },
      onState: (s) => states.push(s),
      onBroken: (code) => void broken.push(code),
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { at: now + ms, fn }
        timers.push(t)
        return t
      },
      clearTimer: (t) => {
        timers = timers.filter((x) => x !== t)
      },
      ...(perSecond ? { perSecond } : {}),
    },
    startNotSent,
  )
}
/** Lets every promise already settled run its callbacks (a macrotask passes after all the microtasks). */
const tick = () => new Promise<void>((r) => setTimeout(r, 0))
const advance = async (ms: number) => {
  now += ms
  const due = timers.filter((t) => t.at <= now)
  timers = timers.filter((t) => t.at > now)
  for (const t of due) t.fn()
  await tick()
}
const last = () => states[states.length - 1] as BrowserInputState

beforeEach(() => {
  now = 1000
  timers = []
  sent = []
  states = []
  broken = []
  settle = []
  refusals = []
  auto = true
})

describe('the order and the count', () => {
  it('numbers frames 1, 2, 3 in the order they were done, each once', async () => {
    const q = make()
    for (const x of [1, 2, 3]) q.push(click(x))
    await tick()
    expect(sent.map((s) => [s.n, (s.ev as { x: number }).x])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ])
  })
  it('keeps one frame in flight: the next goes only when the last is on the socket', async () => {
    auto = false
    const q = make()
    q.push(click(1))
    q.push(click(2))
    await tick()
    expect(settle).toHaveLength(1)
    expect(last().waiting).toBe(2)
    settle[0]?.ok()
    await tick()
    settle[1]?.ok()
    expect(sent.map((s) => s.n)).toEqual([1, 2])
  })
})

describe('at most once', () => {
  it('never re-sends a frame that could not leave: it is Not sent, its n is free, and what waited behind it is Not sent too', async () => {
    auto = false
    const q = make()
    q.push(click(1))
    q.push(click(2))
    q.push(click(3))
    await tick()
    settle[0]?.no()
    await tick()
    expect(last()).toEqual({ waiting: 0, notSent: 3 })
    expect(settle).toHaveLength(1) // nothing was sent again
    auto = true
    q.push(click(4))
    await tick()
    expect(sent[0]).toMatchObject({ n: 1 }) // the n that never left is used by the next one
    expect(last().notSent).toBe(0) // and a frame that leaves clears the count
  })
  it('ends the view when a sent frame is refused (the Mac drops everything after a gap)', async () => {
    const q = make()
    q.push(click(1))
    await tick()
    refusals[0]?.('stale')
    expect(broken).toEqual(['stale'])
    expect(q.push(click(2))).toBe(false)
    await tick()
    expect(sent).toHaveLength(1)
  })
  it('takes nothing after it stopped, and counts what had not left as Not sent', async () => {
    auto = false
    const q = make()
    q.push(click(1))
    q.push(click(2))
    q.push(click(3))
    await tick()
    q.stop()
    expect(last().notSent).toBe(2)
    expect(q.push(click(4))).toBe(false)
  })
  it('counts events done before it existed (the view was still opening) as Not sent until one goes out', async () => {
    const q = make(undefined, 2)
    q.stop()
    expect(last().notSent).toBe(2)
    const r = make(undefined, 2)
    r.push(click(1))
    await tick()
    expect(last().notSent).toBe(0)
  })
  it('refuses to hold more than its queue limit, and says so', async () => {
    auto = false
    const q = make()
    q.push(click(0))
    await tick()
    for (let i = 0; i < INPUT_QUEUE_MAX + 5; i++) q.push(click(i))
    expect(last().notSent).toBe(5)
  })
})

describe('the rate cap', () => {
  it('sends at most 50 in a second, under the relay limit; the rest wait for the second to pass, in order', async () => {
    expect(BROWSER_PAGE_INPUT_PER_S).toBe(50)
    expect(BROWSER_PAGE_INPUT_PER_S).toBeLessThan(BROWSER_INPUT_PER_S)
    const q = make()
    for (let i = 0; i < 60; i++) q.push(click(i))
    await tick()
    expect(sent).toHaveLength(50)
    await advance(999)
    expect(sent).toHaveLength(50)
    await advance(1)
    expect(sent).toHaveLength(60)
    expect(sent.map((s) => s.n)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1))
  })
})

describe('a frame the relay held back (rate_limited)', () => {
  const xs = () => sent.map((s) => [s.n, (s.ev as { x: number }).x])

  it('goes again under the same n after a pause, with those after it; their own refusals change nothing', async () => {
    const q = make()
    for (const x of [1, 2, 3]) q.push(click(x))
    await tick()
    refusals[1]?.('rate_limited')
    refusals[2]?.('rate_limited')
    q.push(click(4))
    await tick()
    expect(sent).toHaveLength(3) // paused
    expect(last().waiting).toBe(3)
    await advance(RATE_PAUSE_MS)
    expect(xs().slice(3)).toEqual([
      [2, 2],
      [3, 3],
      [4, 4],
    ])
    expect(broken).toEqual([])
    expect(last()).toEqual({ waiting: 0, notSent: 0 })
  })
  it('stops a later frame that was still being signed from leaving ahead of it', async () => {
    auto = false
    const q = make()
    q.push(click(1))
    q.push(click(2))
    await tick()
    settle[0]?.ok()
    await tick()
    refusals[0]?.('rate_limited') // frame 2 is being signed
    settle[1]?.ok()
    await tick()
    expect(xs()).toEqual([[1, 1]])
    auto = true
    await advance(RATE_PAUSE_MS)
    expect(xs()).toEqual([
      [1, 1],
      [1, 1],
      [2, 2],
    ])
  })
  it('ends the view once it has been held back too often in a row', async () => {
    const q = make()
    q.push(click(1))
    await tick()
    for (let i = 0; i < RATE_ROUNDS_MAX; i++) {
      refusals.at(-1)?.('rate_limited')
      await advance(RATE_PAUSE_MS)
    }
    expect(sent).toHaveLength(RATE_ROUNDS_MAX + 1)
    expect(broken).toEqual([])
    refusals.at(-1)?.('rate_limited')
    expect(broken).toEqual(['rate_limited'])
    expect(q.push(click(2))).toBe(false)
  })
})

describe('coalescing', () => {
  it('replaces a waiting move with the newer one, and adds waiting wheel turns', async () => {
    auto = false
    const q = make()
    q.push(click(0))
    await tick()
    for (const x of [1, 2, 3]) q.push({ type: 'move', x, y: 0 })
    q.push({ type: 'wheel', x: 5, y: 5, dx: 1, dy: 10 })
    q.push({ type: 'wheel', x: 6, y: 6, dx: 2, dy: 20 })
    settle[0]?.ok()
    await tick()
    settle[1]?.ok()
    await tick()
    settle[2]?.ok()
    await tick()
    expect(sent.map((s) => s.ev)).toEqual([
      click(0),
      { type: 'move', x: 3, y: 0 },
      { type: 'wheel', x: 6, y: 6, dx: 3, dy: 30 },
    ])
  })
  it('keeps a merged wheel inside the protocol limit, so a fast fling never ends the view', async () => {
    auto = false
    const q = make()
    q.push(click(0))
    await tick()
    for (let i = 0; i < 4; i++) q.push({ type: 'wheel', x: 5, y: 5, dx: -BROWSER_WHEEL_MAX, dy: BROWSER_WHEEL_MAX })
    settle[0]?.ok()
    await tick()
    settle[1]?.ok()
    await tick()
    expect(sent[1]?.ev).toEqual({ type: 'wheel', x: 5, y: 5, dx: -BROWSER_WHEEL_MAX, dy: BROWSER_WHEEL_MAX })
  })
  it('never merges keys or text', async () => {
    auto = false
    const q = make()
    q.push(click(0))
    q.push({ type: 'text', s: 'a' })
    q.push({ type: 'text', s: 'b' })
    expect(last().waiting).toBe(3)
  })
})

describe('settled()', () => {
  it('resolves when the rate timer fires on an empty queue', async () => {
    const input = make(1)
    input.push(click(1))
    input.push(click(2)) // over the cap: waits for the timer
    await tick()
    input.dropWaiting(() => false)
    let done = false
    void input.settled().then(() => {
      done = true
    })
    await tick()
    expect(done).toBe(false)
    await advance(1000)
    await tick()
    expect(done).toBe(true)
  })
})
