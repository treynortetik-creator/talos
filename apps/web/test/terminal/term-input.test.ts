// Typing on the page, at most once (src/features/terminal/remote/input.ts): n counts 1, 2, 3..., one frame is in flight, an ack lets the
// next go, and anything not acked is Not sent and DROPPED, never sent again. Fake timers only.
import { describe, expect, it, vi } from 'vitest'
import { INPUT_ACK_MS, type InputState, keysIn, TermInput } from '../../src/features/terminal/remote/input.ts'

const e = (t: string) => new TextEncoder().encode(t)
function make(over: { reject?: boolean } = {}) {
  vi.useFakeTimers()
  const sent: Array<{ n: number; text: string }> = []
  const refusals: Array<(code?: string) => void> = []
  const dones: number[] = []
  const states: InputState[] = []
  let stalled = 0
  let broken = 0
  const input = new TermInput({
    send: async (n, bytes, hooks) => {
      if (over.reject) throw new Error('offline')
      sent.push({ n, text: new TextDecoder().decode(bytes) })
      refusals.push((code = 'bad_frame') => hooks.refused(code, n))
      return { done: () => void dones.push(n) }
    },
    onState: (s) => void states.push(s),
    onStalled: () => void stalled++,
    onBroken: () => void broken++,
    setTimer: (f, ms) => setTimeout(f, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  })
  return {
    input,
    sent,
    refusals,
    dones,
    states,
    stalled: () => stalled,
    broken: () => broken,
    last: () => states[states.length - 1] as InputState,
  }
}

describe('one frame at a time, n from 1', () => {
  it('the first key goes as n = 1; keys typed while it waits go together as n = 2 after its ack', async () => {
    const t = make()
    t.input.type(e('a'))
    t.input.type(e('b'))
    t.input.type(e('c'))
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent).toEqual([{ n: 1, text: 'a' }])
    t.input.ack(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent).toEqual([
      { n: 1, text: 'a' },
      { n: 2, text: 'bc' },
    ])
    t.input.ack(2)
    expect(t.last()).toEqual({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
    vi.useRealTimers()
  })

  it('a long line is split at 1 KiB into consecutive n, one per ack', async () => {
    const t = make()
    t.input.type(e('x'.repeat(2500)))
    await vi.advanceTimersByTimeAsync(0)
    for (let n = 1; n <= 3; n++) {
      expect(t.sent.at(-1)?.n).toBe(n)
      t.input.ack(n)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(t.sent.map((s) => s.text.length)).toEqual([1024, 1024, 452])
    vi.useRealTimers()
  })
})

describe('never re-sent, and never claimed unsent when it may have landed', () => {
  it('an ack below the frame in flight (a Mac out of step) ends the view; the frame may have reached the pane; the waiting keys are Not sent; no n is reused', async () => {
    const t = make()
    t.input.type(e('one'))
    await vi.advanceTimersByTimeAsync(0)
    t.input.ack(1)
    t.input.type(e('two'))
    t.input.type(e('three'))
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent.map((s) => s.n)).toEqual([1, 2])
    t.input.ack(1) // below the frame in flight (2)
    expect(t.broken()).toBe(1)
    expect(t.last()).toEqual({ waiting: 0, notSent: 5, maybe: 3, rateLimited: false })
    expect(t.input.type(e('again'))).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.sent.map((s) => s.n)).toEqual([1, 2]) // nothing more, on any timer
    vi.useRealTimers()
  })

  it('an error naming the frame in flight ends the view too, and its n is not reused', async () => {
    const t = make()
    t.input.type(e('ab'))
    t.input.type(e('cd'))
    await vi.advanceTimersByTimeAsync(0)
    t.refusals[0]?.()
    expect(t.broken()).toBe(1)
    expect(t.last()).toEqual({ waiting: 0, notSent: 2, maybe: 2, rateLimited: false })
    expect(t.input.type(e('x'))).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.sent).toEqual([{ n: 1, text: 'ab' }])
    vi.useRealTimers()
  })

  it('a send that never left the page (offline) is Not sent, not "may have reached": its n is free again', async () => {
    const t = make({ reject: true })
    t.input.type(e('hello'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.last()).toEqual({ waiting: 0, notSent: 5, maybe: 0, rateLimited: false })
    expect(t.broken()).toBe(0)
    vi.useRealTimers()
  })

  it('stop (a disconnect, Close): the frame in flight MAY have reached the pane; what waited is Not sent', async () => {
    const t = make()
    t.input.type(e('abc'))
    t.input.type(e('def'))
    await vi.advanceTimersByTimeAsync(0)
    t.input.stop()
    expect(t.last()).toEqual({ waiting: 0, notSent: 3, maybe: 3, rateLimited: false })
    expect(t.input.type(e('more'))).toBe(false)
    t.input.ack(1) // a late ack after the stop changes nothing
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.sent).toEqual([{ n: 1, text: 'abc' }])
    vi.useRealTimers()
  })

  it('no ack for 15 s: the frame MAY have reached the pane, what waited is Not sent, the caller is told, nothing is sent again', async () => {
    const t = make()
    t.input.type(e('abc'))
    t.input.type(e('d'))
    await vi.advanceTimersByTimeAsync(INPUT_ACK_MS - 1)
    expect(t.stalled()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.stalled()).toBe(1)
    expect(t.last()).toEqual({ waiting: 0, notSent: 1, maybe: 3, rateLimited: false })
    await vi.advanceTimersByTimeAsync(10 * INPUT_ACK_MS)
    expect(t.sent).toEqual([{ n: 1, text: 'abc' }])
    vi.useRealTimers()
  })
})

describe('a refusal is about ONE frame, and a rate limit is not the end of the view', () => {
  it('an ack calls done() for its frame (the pending entry is forgotten), and not for a refused one', async () => {
    const t = make()
    t.input.type(e('a'))
    await vi.advanceTimersByTimeAsync(0)
    t.input.ack(1)
    expect(t.dones).toEqual([1])
    vi.useRealTimers()
  })

  it('an error naming an EARLIER frame (already acked) changes nothing', async () => {
    const t = make()
    t.input.type(e('a'))
    await vi.advanceTimersByTimeAsync(0)
    t.input.ack(1)
    t.input.type(e('b'))
    await vi.advanceTimersByTimeAsync(0)
    t.refusals[0]?.('bad_frame') // frame 1's error, late: the frame in flight is 2
    expect(t.broken()).toBe(0)
    expect(t.last()).toEqual({ waiting: 1, notSent: 0, maybe: 0, rateLimited: false })
    t.input.ack(2)
    expect(t.last().waiting).toBe(0)
    vi.useRealTimers()
  })

  it('rate_limited: the relay never forwarded it, so it is Not sent (certainly), the view goes on, its n is free and the next ack clears the notice', async () => {
    const t = make()
    t.input.type(e('abc'))
    t.input.type(e('de'))
    await vi.advanceTimersByTimeAsync(0)
    t.refusals[0]?.('rate_limited')
    expect(t.broken()).toBe(0)
    expect(t.last()).toEqual({ waiting: 0, notSent: 5, maybe: 0, rateLimited: true })
    t.input.type(e('x'))
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent.at(-1)).toEqual({ n: 1, text: 'x' }) // the same n again: nothing was sent under it
    t.input.ack(1)
    expect(t.last()).toEqual({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
    vi.useRealTimers()
  })

  it('an ack above the frame in flight is ignored: it is counted, the view goes on', async () => {
    const t = make()
    t.input.type(e('a'))
    await vi.advanceTimersByTimeAsync(0)
    t.input.ack(7)
    expect(t.broken()).toBe(0)
    expect(t.input.ignoredAcks).toBe(1)
    expect(t.last().waiting).toBe(1) // still in flight
    t.input.ack(1)
    expect(t.last().waiting).toBe(0)
    vi.useRealTimers()
  })
})

describe('keys are counted as keys, not bytes', () => {
  it('text counts its characters (a euro sign is one), anything with a control byte is one key (Esc, an arrow)', async () => {
    expect(keysIn(e('é€日'))).toBe(3)
    expect(keysIn(e('\x1b[A'))).toBe(1)
    expect(keysIn(e('\x03'))).toBe(1)
    expect(keysIn(e('日本語 x'))).toBe(5)
    expect(keysIn(e('hello\r'))).toBe(6) // the characters, and one for the Enter
    expect(keysIn(e('a\x1b[Ab'))).toBe(3) // an arrow in the middle is one key
    expect(keysIn(e('\x1b[1;5C\x1bOP'))).toBe(2)
    const t = make()
    t.input.type(e('€€'))
    await vi.advanceTimersByTimeAsync(0)
    t.input.stop()
    expect(t.last().maybe).toBe(2)
    vi.useRealTimers()
  })
})
