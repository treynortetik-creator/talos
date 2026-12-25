import { b64urlEncode, newUlid, parseFrame } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addressToUrl } from '../../src/features/browser/address.ts'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { BrowserInput, type BrowserInputState, RATE_PAUSE_MS } from '../../src/features/browser/input.ts'
import { keyEvent, typedEvents } from '../../src/features/browser/keys.ts'
import { AGAIN_MS, AGAIN_SLOW_MS, BrowserSession, type BrowserViewState } from '../../src/features/browser/session.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { BROWSER_WORDS } from '../../src/features/browser/words.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

// A key sent down must come up: a view that loses the keyboard (Shift+Escape, a click elsewhere, a window switch, the view ending,
describe('held keys', () => {
  const key = (
    k: string,
    code: string,
    down: boolean,
    mods: Array<'alt' | 'ctrl' | 'meta' | 'shift'> = [],
  ): BrowserEv => ({
    type: 'key',
    key: k,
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

    it('lets go of every key still down, once, with the modifiers then held, the modifiers last', async () => {
      await watching()
      session.act(key('Shift', 'ShiftLeft', true, ['shift']))
      session.act(key('a', 'KeyA', true, ['shift']))
      await flush()
      session.releaseKeys()
      session.releaseKeys()
      await flush()
      expect(sent()).toEqual([
        key('Shift', 'ShiftLeft', true, ['shift']),
        key('a', 'KeyA', true, ['shift']),
        key('a', 'KeyA', false, ['shift']),
        key('Shift', 'ShiftLeft', false),
      ])
    })
    it('on a Mac, when Meta comes up the other keys still down are let go first, and their later keyups are dropped', async () => {
      await watching()
      session.act(key('Meta', 'MetaLeft', true, ['meta']))
      session.act(key('k', 'KeyK', true, ['meta']))
      session.act(key('Meta', 'MetaLeft', false))
      await flush()
      expect(session.act(key('k', 'KeyK', false))).toBe(false)
      await flush()
      expect(sent()).toEqual([
        key('Meta', 'MetaLeft', true, ['meta']),
        key('k', 'KeyK', true, ['meta']),
        key('k', 'KeyK', false, ['meta']),
        key('Meta', 'MetaLeft', false),
      ])
      session.releaseKeys()
      await flush()
      expect(sent()).toHaveLength(4)
    })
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

  describe('the stage', () => {
    let client: FakeClient
    beforeEach(() => {
      client = setup()
    })
    afterEach(() => {
      cleanup()
      client.close()
    })
    const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))
    async function mount() {
      const view = render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={['/browser']}>
            <BrowserScreen />
          </MemoryRouter>
        </ClientProvider>,
      )
      await screen.findByTestId('browser-bar')
      await settle()
      const stage = screen.getByTestId('browser-stage')
      stage.focus()
      return { view, stage }
    }
    const keys = () => client.fakeBrowser.inputs.map((i) => i.ev).filter((e) => e.type === 'key')

    it('a click elsewhere (the stage loses focus) lets go of the keys down, with the modifiers still held', async () => {
      const { stage } = await mount()
      fireEvent.keyDown(stage, { key: 'Control', code: 'ControlLeft', ctrlKey: true })
      fireEvent.keyDown(stage, { key: 'a', code: 'KeyA', ctrlKey: true })
      act(() => stage.blur())
      await settle()
      await settle()
      expect(keys()).toEqual([
        key('Control', 'ControlLeft', true, ['ctrl']),
        key('a', 'KeyA', true, ['ctrl']),
        key('a', 'KeyA', false, ['ctrl']),
        key('Control', 'ControlLeft', false),
      ])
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
  })
})

// What the keyboard becomes (features/browser/keys.ts, address.ts): printable runs are text, other keys are key down and up, text is
// cut to the protocol's limit without splitting a character, the phone's keyboard maps the same way, and a web address is checked.
describe('keys', () => {
  const k = (key: string, over: Partial<Record<'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => ({
    key,
    code: `Key${key.toUpperCase()}`,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    ...over,
  })

  describe('a key on a computer', () => {
    it('goes as a real key down and up when printable, so Space and single-key shortcuts reach the page', () => {
      expect(keyEvent(k('h'), true)).toEqual({ type: 'key', key: 'h', code: 'KeyH', mods: [], down: true })
      expect(keyEvent(k('h'), false)).toEqual({ type: 'key', key: 'h', code: 'KeyH', mods: [], down: false })
      expect(keyEvent(k('H', { shiftKey: true }), true)).toEqual({
        type: 'key',
        key: 'H',
        code: 'KeyH',
        mods: ['shift'],
        down: true,
      })
      expect(keyEvent({ ...k(' '), code: 'Space' }, true)).toEqual({
        type: 'key',
        key: ' ',
        code: 'Space',
        mods: [],
        down: true,
      })
    })
    it('goes as key down then key up when it is named or has Ctrl or Meta', () => {
      expect(keyEvent({ ...k('Enter'), code: 'Enter' }, true)).toEqual({
        type: 'key',
        key: 'Enter',
        code: 'Enter',
        mods: [],
        down: true,
      })
      expect(keyEvent({ ...k('Enter'), code: 'Enter' }, false)).toMatchObject({ down: false })
      expect(keyEvent(k('a', { ctrlKey: true, shiftKey: true }), true)).toEqual({
        type: 'key',
        key: 'a',
        code: 'KeyA',
        mods: ['ctrl', 'shift'],
        down: true,
      })
      expect(keyEvent(k('c', { metaKey: true }), true)).toMatchObject({ type: 'key' })
    })
  })

  describe("a phone's keyboard", () => {
    it('sends typed text and a finished composition as text', () => {
      expect(typedEvents({ inputType: 'insertText', data: 'hi' })).toEqual([{ type: 'text', s: 'hi' }])
      expect(typedEvents({ inputType: 'compositionend', data: 'héllo' })).toEqual([{ type: 'text', s: 'héllo' }])
    })
    it('sends Backspace and Return as keys, down and up', () => {
      expect(typedEvents({ inputType: 'deleteContentBackward', data: null })).toEqual([
        { type: 'key', key: 'Backspace', code: 'Backspace', mods: [], down: true },
        { type: 'key', key: 'Backspace', code: 'Backspace', mods: [], down: false },
      ])
      expect(typedEvents({ inputType: 'insertLineBreak', data: null }).map((e) => (e as { key: string }).key)).toEqual([
        'Enter',
        'Enter',
      ])
    })
  })

  describe('the address bar', () => {
    it('opens a web address and gives a bare host https', () => {
      expect(addressToUrl('https://example.com/a?b=1')).toEqual({ ok: true, url: 'https://example.com/a?b=1' })
      expect(addressToUrl(' example.com ')).toEqual({ ok: true, url: 'https://example.com/' })
      expect(addressToUrl('example.com:8443/x')).toEqual({ ok: true, url: 'https://example.com:8443/x' })
      expect(addressToUrl('http://example.com')).toEqual({ ok: true, url: 'http://example.com/' })
    })
    it('opens a local dev server over http, not https', () => {
      expect(addressToUrl('localhost:3000/x')).toEqual({ ok: true, url: 'http://localhost:3000/x' })
      expect(addressToUrl('localhost')).toEqual({ ok: true, url: 'http://localhost/' })
      expect(addressToUrl('127.0.0.1:8080')).toEqual({ ok: true, url: 'http://127.0.0.1:8080/' })
      expect(addressToUrl('[::1]:5173/a')).toEqual({ ok: true, url: 'http://[::1]:5173/a' })
      expect(addressToUrl('https://localhost:3000/')).toEqual({ ok: true, url: 'https://localhost:3000/' })
    })
    it('refuses anything else: a script, data, a file, nothing', () => {
      for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', '', '   ', 'a'.repeat(9000)])
        expect(addressToUrl(bad), bad).toEqual({ ok: false })
    })
  })
})

// The page and the protocol agree: every frame the fake Mac sends parses under the real schemas (parseFrame), every frame the page
// sends (open, input of every kind, close, ack) parses too, and what is out of range is made to fit or dropped before it is sent.
describe('protocol parse', () => {
  const SIGNED = {
    device_id: 'd_rjxnk4xufxem5xago5zd',
    osig: 'sKoKpIZ73EuMjJda9bK8HVOoVnXZ6D66x4-Q0dnySWXaT5Rk39Y0wm8988DiYgTpFnXFlNAYcIywNFuQZhsoTw',
  }
  let client: FakeClient
  let session: BrowserSession
  let fromMac: unknown[]
  beforeEach(() => {
    vi.useFakeTimers()
    client = createFakeClient({})
    fromMac = []
    for (const t of ['browser.frame', 'browser.tabs', 'browser.install', 'browser.closed'] as const)
      client.onFrame(t, (f) => void fromMac.push(f))
    session = new BrowserSession({ client, sink: { draw: () => Promise.resolve() }, onView: () => {} })
  })
  afterEach(() => {
    session.dispose()
    client.close()
    vi.useRealTimers()
  })
  const flush = () => vi.advanceTimersByTimeAsync(0)

  describe('the page under the real schemas', () => {
    it('sends an open, inputs of every kind, a credit and a close that parse', async () => {
      await session.start(99999.4, 0.2) // out of range: the open asks for a size the protocol takes
      await flush()
      const evs: BrowserEv[] = [
        { type: 'click', x: 1, y: 2, button: 'left', count: 2 },
        { type: 'down', x: 1, y: 2, button: 'left' },
        { type: 'move', x: 3, y: 4 },
        { type: 'up', x: 3, y: 4, button: 'left' },
        { type: 'wheel', x: 5, y: 6, dx: 0, dy: 120 },
        { type: 'key', key: 'Enter', code: 'Enter', mods: ['ctrl', 'shift'], down: true },
        { type: 'text', s: 'hi' },
        { type: 'nav', url: 'https://example.org/' },
        { type: 'back' },
        { type: 'forward' },
        { type: 'reload' },
        { type: 'tab', op: 'new' },
        { type: 'tab', op: 'select', tab_id: 'tab_1' },
        { type: 'tab', op: 'close', tab_id: 'tab_2' },
      ]
      for (const ev of evs) {
        session.act(ev)
        await flush()
      }
      session.close()
      const sent = client.fakeBrowser.sent
      const inputs = sent.filter((f) => f.type === 'browser.input')
      // the close lets go of the Enter still held down: one key-up after the fourteen
      expect(inputs).toHaveLength(evs.length + 1)
      expect(inputs.at(-1)).toMatchObject({ ev: { type: 'key', key: 'Enter', code: 'Enter', down: false } })
      for (const f of sent) {
        const signed = f.type !== 'browser.ack'
        const frame = { v: 1, id: newUlid(), ts: new Date().toISOString(), ...(signed ? SIGNED : {}), ...f }
        const r = parseFrame(frame, { direction: 'app_to_relay' })
        expect(r.ok, `${f.type}: ${JSON.stringify(r)}`).toBe(true)
      }
    })
  })
})

// The Browser view's session (features/browser/session.ts) against the fake client's made-up browser and a fake canvas: what it
// sends, what it draws and in what order, the credit after each frame drawn, the tabs, the states and how a view ends, and that
// nothing drawn or done is kept. The screen itself, under the real CSP, is test/browser/browser-panel.spec.ts.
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

  describe('a browser that is not installed', () => {
    it('shows the percent while it installs, then watches by itself when the Mac opens the view', async () => {
      client.fakeBrowser.needInstall(202)
      await session.start(1000, 600, true)
      await flush()
      expect(view()).toEqual({ phase: 'installing', pct: 0 })
      client.fakeBrowser.installProgress(37)
      expect(view()).toEqual({ phase: 'installing', pct: 37 })
      client.fakeBrowser.finishInstall()
      await flush()
      expect(view().phase).toBe('watching')
    })
  })

  describe('a browser that was not running when the page asked', () => {
    const DOWN = "The browser isn't running on your Mac: Chrome ended."
    const down = async () => {
      client.fakeBrowser.refuseNext('refused', 'Chrome ended.')
      await session.start(1000, 600)
      await flush()
      expect(view()).toEqual({ phase: 'ended', words: DOWN })
    }
    const opens = () => sentOf('browser.open')

    it('switches to the browser by itself once it is running, as a new view', async () => {
      await down()
      await vi.advanceTimersByTimeAsync(AGAIN_MS)
      expect(view().phase).toBe('watching')
      expect(opens()).toHaveLength(2)
      expect(opens()[1]).toMatchObject({ max_w: 1000, max_h: 600 })
      expect(opens()[1]).not.toHaveProperty('install')
      expect(opens()[1]?.view_id).not.toBe(opens()[0]?.view_id)
      await vi.advanceTimersByTimeAsync(AGAIN_SLOW_MS * 3)
      expect(opens()).toHaveLength(2)
    })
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
    it('keeps no picture: the view holds sizes and words only, and nothing is put in storage', async () => {
      await watching()
      frame(3)
      await flush()
      const text = JSON.stringify(views)
      expect(text).not.toContain('jpeg')
      expect(text).not.toContain(b64urlEncode(Uint8Array.of(1, 2, 3)))
      expect(localStorage.length + sessionStorage.length).toBe(0)
    })
  })

  describe('input', () => {
    it('ends the view, and tells the Mac, when an input is refused', async () => {
      await watching()
      client.fakeBrowser.failNextInput('stale')
      session.act({ type: 'text', s: 'a' })
      await flush()
      await flush()
      expect(view()).toMatchObject({ phase: 'ended', words: expect.stringContaining(BROWSER_WORDS.outOfStep) })
      expect(sentOf('browser.close')).toHaveLength(1)
      expect(session.act({ type: 'text', s: 'b' })).toBe(false)
    })
  })

  describe('how a view ends, and what it says', () => {
    it('Close tells the Mac once and goes idle; later frames are not drawn', async () => {
      await watching()
      const id = session.id
      const n = drawn.length
      session.close()
      expect(view()).toEqual({ phase: 'idle' })
      expect(sentOf('browser.close')).toEqual([{ type: 'browser.close', view_id: id }])
      client.emit('browser.frame', {
        view_id: id as string,
        seq: 9,
        tab_id: 't',
        w: 8,
        h: 8,
        jpeg: 'AQID',
        url: 'u',
        title: 't',
      })
      await flush()
      expect(drawn).toHaveLength(n)
    })
  })
})
