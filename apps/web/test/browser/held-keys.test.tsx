// A key sent down must come up: a view that loses the keyboard (Shift+Escape, a click elsewhere, a window switch, the view ending,
// the screen unmounting) lets go of every key still down, once, and a Mac that swallows other keys' keyups while Cmd is held does
// not leave them down. Nothing is sent for a key that was not sent down, and nothing once the view is over.
import { b64urlEncode } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { RATE_PAUSE_MS } from '../../src/features/browser/input.ts'
import { BrowserSession, type BrowserViewState } from '../../src/features/browser/session.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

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
const SHIFT = { key: 'Shift', code: 'ShiftLeft' }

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
  it('sends nothing for a key that was not sent down', async () => {
    await watching()
    expect(session.act(key('x', 'KeyX', false))).toBe(false)
    session.releaseKeys()
    await flush()
    expect(sent()).toEqual([])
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
  it('a view the Mac ended is over: nothing is sent, and the next view starts with nothing held', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    client.fakeBrowser.end('ended')
    session.releaseKeys()
    await flush()
    expect(sent()).toHaveLength(1)
    await session.start(1000, 600)
    await flush()
    session.releaseKeys()
    await flush()
    expect(sent()).toHaveLength(1)
  })
})

describe('the session, with a slow or failing link', () => {
  let client: FakeClient
  let session: BrowserSession
  let order: string[]
  /** Calls of the made-up browser's input in order; `gate` holds the first of them (a slow link), later ones go through. */
  let gate: { release(): void } | null
  let views: BrowserViewState[]
  beforeEach(() => {
    vi.useFakeTimers()
    client = createFakeClient({})
    views = []
    session = new BrowserSession({ client, sink: { draw: () => Promise.resolve() }, onView: (v) => void views.push(v) })
    order = []
    gate = null
  })
  afterEach(() => {
    session.dispose()
    client.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  const flush = () => vi.advanceTimersByTimeAsync(0)
  const name = (ev: BrowserEv) => (ev.type === 'key' ? `${ev.key}:${ev.down ? 'down' : 'up'}` : ev.type)
  async function watching() {
    await session.start(1000, 600)
    await flush()
  }
  /** From the next input on, the first call waits for `gate.release()`, and every call is logged in `order`. */
  function slow(opts: { holdFirst?: boolean; failFirst?: boolean } = {}) {
    let first = true
    vi.spyOn(client.fakeBrowser, 'input').mockImplementation((_id, _n, ev) => {
      order.push(name(ev))
      if (first && opts.failFirst) {
        first = false
        return Promise.reject(new Error('offline'))
      }
      if (first && opts.holdFirst) {
        first = false
        return new Promise<void>((resolve) => {
          gate = { release: resolve }
        })
      }
      return Promise.resolve()
    })
    vi.spyOn(client.fakeBrowser, 'close').mockImplementation(() => {
      order.push('close')
      return Promise.resolve()
    })
  }
  const click: BrowserEv = { type: 'click', x: 1, y: 1, button: 'left', count: 1 }

  it('what waited before the close is not replayed, and the keys still down come up before it', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click) // in flight, held by the slow link
    session.act(click)
    session.act(click)
    session.act(key('a', 'KeyA', true, ['shift'])) // never left: not down at the Mac
    session.close()
    expect(order).toEqual(['click'])
    gate?.release()
    await flush()
    expect(order).toEqual(['click', 'Shift:up', 'close'])
  })

  it('a backlog of keys past the queue limit does not keep the ups from going first', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click)
    for (let i = 0; i < 300; i++) session.act(key('a', 'KeyA', true, ['shift']))
    session.close()
    gate?.release()
    await flush()
    expect(order).toEqual(['click', 'Shift:up', 'close'])
  })

  it('a close right after a blur waits for the key-ups still queued', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click)
    session.releaseKeys() // the up waits behind the click
    session.close()
    expect(order).toEqual(['click'])
    gate?.release()
    await flush()
    expect(order).toEqual(['click', 'Shift:up', 'close'])
  })

  it('does not replay a rate-limited input after the Mac ends a view that is closing', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    let refuse: (() => void) | undefined
    vi.spyOn(client.fakeBrowser, 'input').mockImplementation((_id, _n, ev, hooks) => {
      order.push(name(ev))
      refuse = () => hooks?.refused('rate_limited', RATE_PAUSE_MS)
      return Promise.resolve()
    })
    session.act(click)
    session.close() // The Shift up is waiting behind the click.
    client.fakeBrowser.end('ended') // The Mac ended the view before the page could send its close.
    refuse?.()
    await vi.advanceTimersByTimeAsync(2 * RATE_PAUSE_MS)
    expect(order).toEqual(['click'])
    expect(client.fakeBrowser.sent.some((frame) => frame.type === 'browser.close')).toBe(false)
  })

  it('a link that never answers holds the close for 2 s, and no longer', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click)
    session.close()
    await vi.advanceTimersByTimeAsync(1999)
    expect(order).toEqual(['click'])
    await vi.advanceTimersByTimeAsync(1)
    expect(order).toEqual(['click', 'close'])
  })

  it('an old input that is refused late does not end the view opened after it', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    let refuse: ((code: string) => void) | null = null
    vi.spyOn(client.fakeBrowser, 'input').mockImplementation((_id, _n, _ev, hooks) => {
      refuse = (code) => hooks?.refused(code, 1)
      return new Promise<void>(() => {})
    })
    session.close() // the Shift up is in flight and never answered
    const again = session.start(1000, 600) // waits for the close, 2 s at most
    await vi.advanceTimersByTimeAsync(2000)
    await again
    await flush()
    expect(session.id).not.toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(views.at(-1)?.phase).toBe('watching')
    ;(refuse as ((code: string) => void) | null)?.('bad_frame')
    await flush()
    expect(views.at(-1)?.phase).not.toBe('ended')
  })

  it('a keydown whose send failed is not held, and a keyup whose send failed stays held', async () => {
    await watching()
    slow({ failFirst: true })
    session.act(key('Shift', 'ShiftLeft', true, ['shift'])) // the send fails: it never left
    await flush()
    session.releaseKeys()
    await flush()
    expect(order).toEqual(['Shift:down']) // no up for a key that was not sent down
    order.length = 0
    session.act(key('Control', 'ControlLeft', true, ['ctrl']))
    await flush()
    vi.spyOn(client.fakeBrowser, 'input').mockRestore()
    order.length = 0
    slow({ failFirst: true })
    session.act(key('Control', 'ControlLeft', false)) // the send fails: still down at the Mac
    await flush()
    session.releaseKeys()
    await flush()
    expect(order).toEqual(['Control:up', 'Control:up'])
  })

  const down = (k: string, code = `Key${k.toUpperCase()}`) => key(k, code, true)
  const up = (k: string, code = `Key${k.toUpperCase()}`) => key(k, code, false)

  it('a held key whose auto-repeat keydown was queued still comes up when the screen is left', async () => {
    await watching()
    session.act(down('ArrowDown', 'ArrowDown'))
    await flush()
    slow({ holdFirst: true })
    session.act(click)
    session.act(down('ArrowDown', 'ArrowDown')) // the repeat, waiting
    session.act({ type: 'move', x: 2, y: 2 })
    session.dispose()
    gate?.release()
    await flush()
    expect(order).toEqual(['click', 'ArrowDown:up', 'close'])
  })

  it('a repeat keydown whose send failed does not make the real keyup be dropped', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ failFirst: true })
    session.act(key('Shift', 'ShiftLeft', true, ['shift'])) // the repeat: never left
    await flush()
    expect(session.act(key('Shift', 'ShiftLeft', false))).toBe(true)
    await flush()
    expect(order).toEqual(['Shift:down', 'Shift:up'])
  })

  it('a dropped [up X, down X] leaves X held once', async () => {
    await watching()
    session.act(down('x'))
    await flush()
    slow({ failFirst: true })
    session.act(up('x')) // in flight, fails
    session.act(down('x')) // waits behind it, and goes with it
    await flush()
    order.length = 0
    session.releaseKeys()
    await flush()
    expect(order).toEqual(['x:up'])
  })

  it('three unusable frames end the view through the close: keys come up first, queued clicks are dropped', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click) // in flight
    session.act(click) // waiting
    const big = b64urlEncode(new Uint8Array(180 * 1024 + 1))
    for (const seq of [10, 11, 12]) {
      client.emit('browser.frame', {
        view_id: session.id as string,
        seq,
        tab_id: 'tab_1',
        w: 16,
        h: 8,
        jpeg: big,
        url: 'https://example.com/x',
        title: 'X',
      })
      await flush()
    }
    expect(views.at(-1)?.phase).toBe('ended')
    gate?.release()
    await flush()
    expect(order).toEqual(['click', 'Shift:up', 'close'])
  })

  it('opening again waits for the close of the view before it, so the relay has its place back', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click)
    session.close()
    const again = session.start(1000, 600)
    await flush()
    const opens = () => client.fakeBrowser.sent.filter((f) => f.type === 'browser.open').length
    expect(opens()).toBe(1)
    gate?.release()
    await flush()
    await again
    expect(order.at(-1)).toBe('close')
    expect(opens()).toBe(2)
  })

  it('an open waits for EVERY close still pending, not only the latest one', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    slow({ holdFirst: true })
    session.act(click)
    session.close() // view A: its Shift up waits behind the held click
    void session.start(1000, 600) // view B waits for A's close...
    await flush()
    session.close() // ...and is closed before it opened: its own end is immediate
    const third = session.start(1000, 600) // view C must still wait for A's close
    await flush()
    const opens = () => client.fakeBrowser.sent.filter((f) => f.type === 'browser.open').length
    expect(opens()).toBe(1)
    gate?.release()
    await flush()
    await third
    expect(order.indexOf('close')).toBeGreaterThan(-1)
    expect(opens()).toBe(2)
  })

  it('keys with no code are told apart by their key', async () => {
    await watching()
    session.act({ type: 'key', key: 'x', code: '', mods: [], down: true })
    session.act({ type: 'key', key: 'y', code: '', mods: [], down: true })
    await flush()
    session.releaseKeys()
    await flush()
    expect(client.fakeBrowser.inputs.map((i) => name(i.ev))).toEqual(['x:down', 'y:down', 'x:up', 'y:up'])
  })

  it('left and right modifiers are separate keys: one coming up leaves the other counted', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    session.act(key('Shift', 'ShiftRight', true, ['shift']))
    await flush()
    session.releaseKeys()
    await flush()
    expect(client.fakeBrowser.inputs.slice(2).map((i) => i.ev)).toEqual([
      key('Shift', 'ShiftLeft', false, ['shift']),
      key('Shift', 'ShiftRight', false),
    ])
  })

  it('Meta coming up lets go of the other keys but not of a modifier still held', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    session.act(key('Meta', 'MetaLeft', true, ['meta', 'shift']))
    session.act(key('k', 'KeyK', true, ['meta', 'shift']))
    session.act(key('Meta', 'MetaLeft', false, ['shift']))
    await flush()
    expect(client.fakeBrowser.inputs.slice(3).map((i) => name(i.ev))).toEqual(['k:up', 'Meta:up'])
    session.releaseKeys()
    await flush()
    expect(client.fakeBrowser.inputs.at(-1)?.ev).toEqual(key('Shift', 'ShiftLeft', false))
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
  const shiftDown = { ...SHIFT, shiftKey: true }

  it('Shift+Escape leaves, and Shift is let go once, with no modifier held; its own later keyup is dropped', async () => {
    const { stage } = await mount()
    fireEvent.keyDown(stage, shiftDown)
    fireEvent.keyDown(stage, { key: 'Escape', code: 'Escape', shiftKey: true })
    await settle()
    await settle()
    const letGo = [key('Shift', 'ShiftLeft', true, ['shift']), key('Shift', 'ShiftLeft', false)]
    expect(keys()).toEqual(letGo)
    fireEvent.keyUp(stage, SHIFT) // a keyup that still comes for the released key
    await settle()
    expect(keys()).toEqual(letGo)
  })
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
  it('the window losing focus (Cmd+Tab) lets go too', async () => {
    const { stage } = await mount()
    fireEvent.keyDown(stage, { key: 'Meta', code: 'MetaLeft', metaKey: true })
    act(() => void window.dispatchEvent(new Event('blur')))
    await settle()
    await settle()
    expect(keys()).toEqual([key('Meta', 'MetaLeft', true, ['meta']), key('Meta', 'MetaLeft', false)])
  })
  it('leaving the screen lets go before the view is closed', async () => {
    const { view, stage } = await mount()
    fireEvent.keyDown(stage, shiftDown)
    await settle()
    view.unmount()
    await settle()
    await settle()
    const order = client.fakeBrowser.sent
      .map((f) => f.type)
      .filter((t) => t === 'browser.input' || t === 'browser.close')
    expect(order).toEqual(['browser.input', 'browser.input', 'browser.close'])
    expect(keys().at(-1)).toEqual(key('Shift', 'ShiftLeft', false))
  })
  it('a view the Mac ended sends nothing on blur', async () => {
    const { stage } = await mount()
    fireEvent.keyDown(stage, shiftDown)
    await settle()
    act(() => client.fakeBrowser.end('ended'))
    act(() => stage.blur())
    await settle()
    expect(keys()).toEqual([key('Shift', 'ShiftLeft', true, ['shift'])])
  })
})
