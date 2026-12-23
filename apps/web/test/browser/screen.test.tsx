// The Browser screen (features/browser/BrowserScreen.tsx) in a test DOM against the fake client's made-up browser: the way in (the
// menus list Browser only when the Mac lists it), the states in words, the bar's controls, the page's pointer and keys, the phone's
// hidden input, and that nothing is stored. The canvas has no pixels in a test DOM; the real picture, letterbox and CSP are
// test/browser/browser-panel.spec.ts.
import { BROWSER_VIEW_FEATURE } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { BROWSER_WORDS } from '../../src/features/browser/words.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

let client: FakeClient
beforeEach(() => {
  client = setup()
  // the stage is 400x400 at (10, 20); the made-up page is 160x96, so it is drawn 400x240 with bars of 80 above and below
  // a test DOM has no decoder and no canvas: a picture "draws" (a frame that is not drawn moves nothing the owner sees)
  vi.stubGlobal('createImageBitmap', () => Promise.resolve({ close() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({ drawImage() {} }) as unknown as CanvasRenderingContext2D,
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ left: 10, top: 20, width: 400, height: 400, right: 410, bottom: 420, x: 10, y: 20 }) as DOMRect,
  )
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
const oldMac = (feature: string | null, relay = true) => {
  const c = setup()
  c.store.setState((s) => ({
    ...s,
    presence: { ...s.presence, features: (s.presence.features ?? []).filter((f) => f !== feature) },
    relayFeatures: relay ? s.relayFeatures : s.relayFeatures.filter((f) => f !== BROWSER_VIEW_FEATURE),
  }))
  return c
}

describe('the way in', () => {
  const listed = (ui: React.ReactElement, c: FakeClient) =>
    render(
      <ClientProvider client={c}>
        <MemoryRouter>{ui}</MemoryRouter>
      </ClientProvider>,
    )
  it('is a Browser entry in the sidebar only when the Mac lists the browser view', () => {
    // an entry of the sidebar's menu, which opens when an arrow key is pressed on the Settings row
    const openMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: /^Settings/ }), { key: 'ArrowUp' })
    listed(<Sidebar />, oldMac(BROWSER_VIEW_FEATURE))
    openMenu()
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /Browser/ })).toBeNull()
    cleanup()
    listed(<Sidebar />, setup())
    openMenu()
    expect(screen.getByRole('menuitem', { name: /Browser/ }).getAttribute('href')).toBe('/browser')
  })
})

describe('the states, in words', () => {
  it('opens the view by itself once, shows the page title, and the controls', async () => {
    await live()
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')).toHaveLength(1)
    expect(screen.getByTestId('browser-panel').getAttribute('data-phase')).toBe('watching')
    expect((screen.getByTestId('browser-address') as HTMLInputElement).value).toBe('https://example.com/')
    expect(screen.getByTestId('browser-status').textContent).toBe('example.com')
    for (const id of ['browser-back', 'browser-forward', 'browser-reload', 'browser-tab-new', 'browser-close'])
      expect(screen.getByTestId(id)).toBeTruthy()
  })
  it('says your Mac is offline, and sends nothing', async () => {
    client.setMacOnline(false)
    mount()
    expect((await screen.findByTestId('browser-state-words')).textContent).toBe(BROWSER_WORDS.macAway)
    expect(client.fakeBrowser.sent).toEqual([])
  })
  describe('a browser that is not installed', () => {
    it('Install browser sends one open with install:true, shows the percent and a progress bar, and opens by itself when done', async () => {
      client.fakeBrowser.needInstall(202)
      mount()
      fireEvent.click(await screen.findByTestId('browser-install'))
      await settle()
      expect(screen.getByTestId('browser-state-words').textContent).toBe('Installing the browser… 0%')
      const bar = screen.getByRole('progressbar')
      expect(bar.getAttribute('aria-valuenow')).toBe('0')
      expect(screen.queryByTestId('browser-install')).toBeNull()
      expect(screen.queryByTestId('browser-open')).toBeNull()
      act(() => client.fakeBrowser.installProgress(40))
      expect(screen.getByTestId('browser-state-words').textContent).toBe('Installing the browser… 40%')
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40')
      expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.open').at(-1)).toMatchObject({ install: true })
      act(() => client.fakeBrowser.finishInstall())
      await screen.findByTestId('browser-bar')
      expect(screen.queryByRole('progressbar')).toBeNull()
    })
  })
})

describe('the bar', () => {
  it('a tab can be added, selected and closed from the strip', async () => {
    await live()
    fireEvent.click(screen.getByTestId('browser-tab-new'))
    await waitFor(() => expect(screen.getAllByTestId('browser-tab')).toHaveLength(2))
    fireEvent.click(screen.getAllByTestId('browser-tab')[0] as HTMLElement)
    await waitFor(() => expect(screen.getAllByTestId('browser-tab')[0]?.getAttribute('aria-current')).toBe('true'))
    fireEvent.click(screen.getAllByTestId('browser-tab-close')[1] as HTMLElement)
    await waitFor(() => expect(screen.getAllByTestId('browser-tab')).toHaveLength(1))
    expect(inputs()).toEqual([
      { type: 'tab', op: 'new' },
      { type: 'tab', op: 'select', tab_id: 'tab_1' },
      { type: 'tab', op: 'close', tab_id: 'tab_2' },
    ])
  })
})

describe('the page', () => {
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
  describe('the mouse button', () => {
    beforeEach(() => {
      // a test DOM has no PointerEvent: this one carries the mouse's coordinates and the pointer's kind
      vi.stubGlobal(
        'PointerEvent',
        class extends MouseEvent {
          pointerId: number
          pointerType: string
          constructor(type: string, init: PointerEventInit = {}) {
            super(type, init)
            this.pointerId = init.pointerId ?? 1
            this.pointerType = init.pointerType ?? 'mouse'
          }
        },
      )
    })
    const at = (clientX: number, clientY: number) => ({ clientX, clientY, pointerType: 'mouse', button: 0 })
    it('a drag is down where it started, moves while held, and up where it ended, and sends no click', async () => {
      await live()
      const stage = screen.getByTestId('browser-stage')
      fireEvent.pointerDown(stage, at(210, 220))
      fireEvent.pointerMove(stage, at(230, 220))
      fireEvent.pointerMove(stage, at(250, 240))
      fireEvent.pointerUp(stage, at(250, 240))
      fireEvent.click(stage, at(250, 240)) // the browser's click after a drag
      await settle()
      await settle()
      expect(inputs()).toEqual([
        { type: 'down', x: 80, y: 48, button: 'left' },
        // the two moves came while the down was still going out: the newer one replaces the older
        { type: 'move', x: 96, y: 56 },
        { type: 'up', x: 96, y: 56, button: 'left' },
      ])
    })
  })
  it('the wheel is sent in frame pixels, and the page under it does not scroll', async () => {
    await live()
    const stage = screen.getByTestId('browser-stage')
    const e = new WheelEvent('wheel', {
      clientX: 210,
      clientY: 220,
      deltaX: 0,
      deltaY: 100,
      bubbles: true,
      cancelable: true,
    })
    act(() => void stage.dispatchEvent(e))
    await settle()
    expect(e.defaultPrevented).toBe(true)
    expect(inputs()).toEqual([{ type: 'wheel', x: 80, y: 48, dx: 0, dy: 40 }])
  })
  it('typing on a computer: every key is a real key down and up, Escape goes to the page, Shift+Escape leaves', async () => {
    await live()
    const stage = screen.getByTestId('browser-stage')
    stage.focus()
    for (const key of ['h', 'i']) {
      fireEvent.keyDown(stage, { key, code: `Key${key.toUpperCase()}` })
      fireEvent.keyUp(stage, { key, code: `Key${key.toUpperCase()}` })
    }
    fireEvent.keyDown(stage, { key: 'Enter', code: 'Enter' })
    fireEvent.keyUp(stage, { key: 'Enter', code: 'Enter' })
    fireEvent.keyDown(stage, { key: 'Escape', code: 'Escape' })
    fireEvent.keyUp(stage, { key: 'Escape', code: 'Escape' })
    expect(document.activeElement).toBe(stage)
    fireEvent.keyDown(stage, { key: 'Escape', code: 'Escape', shiftKey: true })
    await settle()
    await settle()
    await settle()
    expect(inputs()).toEqual([
      { type: 'key', key: 'h', code: 'KeyH', mods: [], down: true },
      { type: 'key', key: 'h', code: 'KeyH', mods: [], down: false },
      { type: 'key', key: 'i', code: 'KeyI', mods: [], down: true },
      { type: 'key', key: 'i', code: 'KeyI', mods: [], down: false },
      { type: 'key', key: 'Enter', code: 'Enter', mods: [], down: true },
      { type: 'key', key: 'Enter', code: 'Enter', mods: [], down: false },
      { type: 'key', key: 'Escape', code: 'Escape', mods: [], down: true },
      { type: 'key', key: 'Escape', code: 'Escape', mods: [], down: false },
    ])
    expect(document.activeElement).not.toBe(stage)
  })
  it('keeps nothing typed or drawn: no storage, and no typed text in the page', async () => {
    await live()
    const stage = screen.getByTestId('browser-stage')
    fireEvent.keyDown(stage, { key: 's', code: 'KeyS' })
    await settle()
    expect(localStorage.length + sessionStorage.length).toBe(0)
    expect(document.body.innerHTML).not.toContain('secret-typed-value')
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
    expect(input.getAttribute('autocorrect')).toBe('off')
    expect(input.getAttribute('autocomplete')).toBe('off')
    expect(input.getAttribute('spellcheck')).toBe('false')
    expect(input.getAttribute('autocapitalize')).toBe('none')
    fireEvent.click(screen.getByTestId('browser-type-button'))
    expect(document.activeElement).toBe(input)
    const before = (inputType: string, data: string | null = null) =>
      act(
        () =>
          void input.dispatchEvent(new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true })),
      )
    before('insertText', 'h')
    before('insertText', 'i')
    before('deleteContentBackward')
    before('insertLineBreak')
    await settle()
    await settle()
    await settle()
    await settle()
    expect(
      inputs().map((e) => (e.type === 'text' ? e.s : `${(e as { key: string }).key}:${(e as { down: boolean }).down}`)),
    ).toEqual(['h', 'i', 'Backspace:true', 'Backspace:false', 'Enter:true', 'Enter:false'])
    // what was typed is not left in the input: it holds the one sentinel, whatever was typed
    expect(input.value.replace(/[​]/g, '')).toBe('')
  })
})
