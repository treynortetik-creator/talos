import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { BROWSER_WORDS } from '../../src/features/browser/words.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

let client: FakeClient
beforeEach(() => {
  client = setup()
  // The 160x96 page fits a 400x400 stage at (10, 20) with bars of 80 above and below.
  vi.stubGlobal('createImageBitmap', () => Promise.resolve({ close() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({ drawImage() {} }) as unknown as CanvasRenderingContext2D,
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, 20, 400, 400))
})
afterEach(() => {
  cleanup()
  client.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const mount = (c: FakeClient = client) =>
  render(
    <ClientProvider client={c}>
      <MemoryRouter initialEntries={['/browser']}>
        <Routes>
          <Route path="/browser" element={<BrowserScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
const inputs = () => client.fakeBrowser.inputs.map((i) => i.ev)
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))
async function live(c: FakeClient = client) {
  mount(c)
  await screen.findByTestId('browser-bar')
  await settle()
}

describe('the states, in words', () => {
  // an update restarts the Mac's helper: the old one goes away under a view that is open, or one that was still opening
  it.each(['watching', 'opening'])('opens again by itself after the Mac went away while %s', async (phase) => {
    if (phase === 'opening') client.fakeBrowser.refuseNext('gone')
    mount()
    await settle()
    if (phase === 'watching') act(() => client.fakeBrowser.end('gone'))
    expect(screen.getByTestId('browser-state-words').textContent).toBe(BROWSER_WORDS.macAway)
    act(() => client.setMacOnline(false))
    await settle()
    act(() => client.setMacOnline(true))
    await screen.findByTestId('browser-bar')
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')).toHaveLength(2)
  })
  it.each(['before', 'after'])(
    'opens again once when a new helper took over at once, its hello %s the end',
    async (order) => {
      const opens = () => client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')
      const hello = () =>
        act(() =>
          client.store.setState((s) => ({ presence: { ...s.presence, features_at: '2026-10-28T15:00:09.000Z' } })),
        )
      await live()
      if (order === 'before') hello()
      act(() => client.fakeBrowser.end('ended'))
      if (order === 'after') hello()
      await screen.findByTestId('browser-bar')
      expect(opens()).toHaveLength(2)
      act(() => client.fakeBrowser.end('ended')) // the same helper ends it: that is no reason to open again
      await settle()
      expect(opens()).toHaveLength(2)
    },
  )
})

describe('the page', () => {
  it('stops the hidden view and opens a fresh one on return', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    mount()
    expect(client.fakeBrowser.sent).toHaveLength(0)
    for (const state of ['visible', 'hidden', 'visible'] as const) {
      visibility.mockReturnValue(state)
      fireEvent(document, new Event('visibilitychange'))
      await settle()
    }
    const views = client.fakeBrowser.sent.filter((f) => f.type !== 'browser.ack')
    expect(views.map((f) => f.type)).toEqual(['browser.open', 'browser.close', 'browser.open'])
    expect(views[2]?.view_id).not.toBe(views[0]?.view_id)
  })

  it('an install goes on while the page is hidden, until its first picture', async () => {
    const open = vi.spyOn(client.fakeBrowser, 'open').mockResolvedValue(undefined)
    const close = vi.spyOn(client.fakeBrowser, 'close')
    mount()
    const view_id = open.mock.calls[0]?.[0].viewId as string
    act(() => client.emit('browser.install', { view_id, pct: 10 }))
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    expect(close).not.toHaveBeenCalled()
    act(() => client.emit('browser.tabs', { view_id, tabs: [] }))
    await settle()
    expect(close).toHaveBeenCalledWith(view_id)
  })

  it('a click is sent in frame pixels through the letterbox, and a click on a bar is not sent', async () => {
    await live()
    const stage = screen.getByTestId('browser-stage')
    // the middle of the stage is the middle of the 160x96 frame
    fireEvent.click(stage, { clientX: 210, clientY: 220 })
    // the top-left corner of the drawn frame (10, 100) is pixel 0,0; the bar above it (y 99) is nowhere
    fireEvent.click(stage, { clientX: 10, clientY: 100 })
    fireEvent.click(stage, { clientX: 10, clientY: 99 })
    await settle()
    expect(inputs()).toEqual([
      { type: 'click', x: 80, y: 48, button: 'left', count: 1 },
      { type: 'click', x: 0, y: 0, button: 'left', count: 1 },
    ])
  })
})

describe('the phone', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('coarse'),
      addEventListener() {},
      removeEventListener() {},
      media: q,
    }))
  })
  it('has a keyboard button; its hidden input sends text and Backspace and Return as keys, and is password-safe', async () => {
    await live()
    const input = screen.getByTestId('browser-type-input') as HTMLInputElement
    for (const attr of ['autocorrect', 'autocomplete']) expect(input.getAttribute(attr)).toBe('off')
    expect(input.getAttribute('spellcheck')).toBe('false')
    expect(input.getAttribute('autocapitalize')).toBe('none')
    fireEvent.click(screen.getByTestId('browser-type-button'))
    expect(document.activeElement).toBe(input)
    const before = (inputType: string, data: string | null = null) =>
      fireEvent(input, new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true }))
    before('insertText', 'h')
    before('insertText', 'i')
    before('deleteContentBackward')
    before('insertLineBreak')
    for (let i = 0; i < 4; i++) await settle()
    expect(
      inputs().map((e) => (e.type === 'text' ? e.s : `${(e as { key: string }).key}:${(e as { down: boolean }).down}`)),
    ).toEqual(['h', 'i', 'Backspace:true', 'Backspace:false', 'Enter:true', 'Enter:false'])
    // what was typed is not left in the input: it holds the one sentinel, whatever was typed
    expect(input.value.replace(/[​]/g, '')).toBe('')
  })
  it('keeps nothing typed or drawn: no storage, and no typed text in the page', async () => {
    await live()
    const input = screen.getByTestId('browser-type-input')
    const data = 'secret-typed-value'
    fireEvent(input, new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true }))
    await settle()
    expect(inputs()).toEqual([{ type: 'text', s: data }])
    expect(localStorage.length + sessionStorage.length).toBe(0)
    expect(document.body.innerHTML).not.toContain(data)
  })
})
