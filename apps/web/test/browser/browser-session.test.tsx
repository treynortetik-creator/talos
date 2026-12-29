import { b64urlEncode } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addressToUrl } from '../../src/features/browser/address.ts'
import { BrowserInput, type BrowserInputState, RATE_PAUSE_MS } from '../../src/features/browser/input.ts'
import { typedEvents } from '../../src/features/browser/keys.ts'
import { BrowserSession, type BrowserViewState } from '../../src/features/browser/session.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

// A key sent down must come up: a view that loses the keyboard (Shift+Escape, a click elsewhere, a window switch, the view ending,
describe('held keys', () => {
  type Mods = Extract<BrowserEv, { type: 'key' }>['mods']
  const key = (key: string, code: string, down: boolean, mods: Mods = []): BrowserEv => ({
    type: 'key',
    key,
    code,
    mods,
    down,
  })

  describe('the session', () => {
    let client: FakeClient
    let session: BrowserSession
    beforeEach(() => {
      vi.useFakeTimers()
      client = createFakeClient({})
      session = new BrowserSession({ client, sink: { draw: () => Promise.resolve() }, onView: () => {} })
    })
    afterEach(() => {
      session.dispose()
      client.close()
      vi.useRealTimers()
    })
    const flush = () => vi.advanceTimersByTimeAsync(0)
    const sent = () => client.fakeBrowser.inputs.map((i) => i.ev)
    async function watching() {
      await session.start(1000, 600)
      await flush()
    }
    it('the owner closing the view lets go first, then closes; so does leaving the screen', async () => {
      await watching()
      session.act(key('Shift', 'ShiftLeft', true, ['shift']))
      session.act(key('a', 'KeyA', true, ['shift']))
      await flush()
      session.close()
      await flush()
      expect(
        client.fakeBrowser.sent
          .map((f) => (f.type === 'browser.input' ? JSON.stringify((f as { ev: unknown }).ev) : f.type))
          .slice(-3),
      ).toEqual([
        JSON.stringify(key('a', 'KeyA', false, ['shift'])),
        JSON.stringify(key('Shift', 'ShiftLeft', false)),
        'browser.close',
      ])
      await session.start(1000, 600)
      await flush()
      session.act(key('Shift', 'ShiftLeft', true, ['shift']))
      await flush()
      session.dispose()
      await flush()
      expect(client.fakeBrowser.sent.map((f) => f.type).slice(-2)).toEqual(['browser.input', 'browser.close'])
      expect(sent().at(-1)).toEqual(key('Shift', 'ShiftLeft', false))
    })
  })
})

// The input queue (features/browser/input.ts): order, n, at most once, the 50 a second cap, rate_limited, move and wheel coalescing, and what is Not
describe('input', () => {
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

  describe('at most once', () => {
    it('never re-sends a frame that could not leave: it is Not sent, its n is free, and what waited behind it is Not sent too', async () => {
      auto = false
      const q = make()
      for (const x of [1, 2, 3]) q.push(click(x))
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
  })
})

// What the keyboard becomes (features/browser/keys.ts, address.ts): printable runs are text, other keys are key down and up, text is
// cut to the protocol's limit without splitting a character, the phone's keyboard maps the same way, and a web address is checked.
describe('keys', () => {
  describe("a phone's keyboard", () => {
    it('sends typed text and a finished composition as text', () => {
      expect(typedEvents({ inputType: 'insertText', data: 'hi' })).toEqual([{ type: 'text', s: 'hi' }])
      expect(typedEvents({ inputType: 'compositionend', data: 'héllo' })).toEqual([{ type: 'text', s: 'héllo' }])
    })
  })

  describe('the address bar', () => {
    it('refuses anything else: a script, data, a file, nothing', () => {
      for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', '', '   ', 'a'.repeat(9000)])
        expect(addressToUrl(bad), bad).toEqual({ ok: false })
    })
  })
})

// The Browser view's session (features/browser/session.ts) against the fake client's made-up browser and a fake canvas: what it
// sends, what it draws and in what order, the credit after each frame drawn, the tabs, the states and how a view ends, and that
// nothing drawn or done is kept.
describe('session', () => {
  let client: FakeClient
  let session: BrowserSession
  let views: BrowserViewState[]
  let drawn: Array<{ bytes: number; w: number; h: number }>
  let drawGate: Array<() => void> | null
  let inputStates: BrowserInputState[]
  let mayAsk: boolean
  const view = () => views[views.length - 1] as BrowserViewState

  beforeEach(() => {
    vi.useFakeTimers()
    client = createFakeClient({})
    views = []
    drawn = []
    drawGate = null
    inputStates = []
    mayAsk = true
    session = new BrowserSession({
      client,
      sink: {
        draw: (jpeg, w, h) => {
          drawn.push({ bytes: jpeg.length, w, h })
          if (!drawGate) return Promise.resolve()
          return new Promise<void>((resolve) => drawGate?.push(resolve))
        },
      },
      onView: (v) => void views.push(v),
      onInput: (i) => void inputStates.push(i),
      againBox: () => (mayAsk ? { maxW: 1000, maxH: 600 } : null),
    })
  })
  afterEach(() => {
    session.dispose()
    client.close()
    vi.useRealTimers()
  })

  const sentOf = (type: string) => client.fakeBrowser.sent.filter((f) => f.type === type)
  const flush = () => vi.advanceTimersByTimeAsync(0)
  async function watching() {
    await session.start(1000, 600)
    await flush()
    expect(view().phase).toBe('watching')
  }
  const frame = (seq: number, over: Record<string, unknown> = {}) =>
    client.emit('browser.frame', {
      view_id: session.id as string,
      seq,
      tab_id: 'tab_1',
      w: 16,
      h: 8,
      jpeg: b64urlEncode(Uint8Array.of(1, 2, 3)),
      url: 'https://example.com/x',
      title: 'X',
      ...over,
    })

  describe('frames and the credit', () => {
    it('draws every frame in order and acks each one after it is drawn, up to its seq', async () => {
      await watching()
      expect(drawn).toHaveLength(2)
      expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 2])
      frame(3)
      await flush()
      expect(drawn.at(-1)).toEqual({ bytes: 3, w: 16, h: 8 })
      expect(sentOf('browser.ack').at(-1)).toMatchObject({ upto: 3, view_id: session.id })
    })
  })
})
