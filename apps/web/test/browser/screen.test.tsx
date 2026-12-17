// The Browser screen (features/browser/BrowserScreen.tsx) in a test DOM against the fake client's made-up browser: the way in (the
// menus list Browser only when the Mac lists it), the states in words, the bar's controls, the page's pointer and keys, the phone's
// hidden input, and that nothing is stored. The canvas has no pixels in a test DOM; the real picture, letterbox and CSP are
// test/browser/browser-panel.spec.ts.
import { BROWSER_CLICK_MODS_FEATURE, BROWSER_VIEW_FEATURE, BrowserEvent } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { BROWSER_WORDS, closedWords } from '../../src/features/browser/words.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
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
  it('is in the phone menu beside Terminal only when the Mac lists it, and the menu closes on the tap', async () => {
    const was = window.matchMedia
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width: 767px'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
    onTestFinished(() => {
      window.matchMedia = was
    })
    usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
    listed(<PhoneChrome />, oldMac(BROWSER_VIEW_FEATURE))
    await screen.findByTestId('phone-menu')
    expect(screen.queryByTestId('menu-browser')).toBeNull()
    cleanup()
    usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
    listed(<PhoneChrome />, setup())
    fireEvent.click(await screen.findByTestId('menu-browser'))
    expect(usePhonePanel.getState().open).not.toBe('menu')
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
  it('says the Mac needs an update when it does not list the browser view', async () => {
    mount(oldMac(BROWSER_VIEW_FEATURE))
    expect((await screen.findByTestId('browser-state-words')).textContent).toBe(BROWSER_WORDS.needsUpdate)
  })
  it('says the relay needs an update when the relay does not list it', async () => {
    const c = oldMac(null, false)
    c.store.setState((s) => ({ ...s, readySeq: 5 }))
    mount(c)
    expect((await screen.findByTestId('browser-state-words')).textContent).toBe(BROWSER_WORDS.relayNeedsUpdate)
  })
  it('does not open while the connection is down, and opens by itself once it is back', async () => {
    client.store.setState((s) => ({ ...s, connection: 'offline' }))
    mount()
    await settle()
    expect(client.fakeBrowser.sent).toEqual([])
    expect(screen.getByTestId('browser-panel').getAttribute('data-phase')).toBe('idle')
    expect(screen.queryByText(/offline|dropped|did not answer/i)).toBeNull()
    act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
    await screen.findByTestId('browser-bar')
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')).toHaveLength(1)
  })
  it('a view that was still opening when the connection dropped is opened again on reconnect, with no stale end', async () => {
    // the first open never gets an answer, as when the socket dies under it
    vi.spyOn(client.browser as NonNullable<typeof client.browser>, 'open').mockImplementationOnce(
      () => new Promise<void>(() => {}),
    )
    mount()
    await settle()
    expect(screen.getByTestId('browser-panel').getAttribute('data-phase')).toBe('opening')
    act(() => client.store.setState((s) => ({ ...s, connection: 'offline' })))
    await settle()
    act(() => client.store.setState((s) => ({ ...s, connection: 'online' })))
    await screen.findByTestId('browser-bar')
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')).toHaveLength(1)
    expect(screen.queryByText(BROWSER_WORDS.openAgain)).toBeNull()
  })
  it('says why it cannot open now, over the words of a view that ended', async () => {
    client.fakeBrowser.refuseNext('refused', 'Chrome ended.')
    mount()
    await screen.findByTestId('browser-state-words')
    client.setMacOnline(false)
    expect((await screen.findByTestId('browser-state-words')).textContent).toBe(BROWSER_WORDS.macAway)
  })
  it('says the browser is not running on your Mac, and Open again is a new view', async () => {
    client.fakeBrowser.refuseNext('refused', 'Chrome ended.')
    mount()
    expect((await screen.findByTestId('browser-state-words')).textContent).toBe(
      "The browser isn't running on your Mac: Chrome ended.",
    )
    fireEvent.click(screen.getByTestId('browser-open'))
    await screen.findByTestId('browser-bar')
    await settle()
    const opens = client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')
    expect(opens).toHaveLength(2)
    expect(opens[0]?.view_id).not.toBe(opens[1]?.view_id)
  })
  describe('a browser that is not installed', () => {
    const SORRY =
      "Couldn't install the browser: the download did not finish. Check your internet connection and try again."
    it('says it is not installed and offers Install browser with the size: no Open again, no maker words', async () => {
      client.fakeBrowser.needInstall(202)
      mount()
      expect((await screen.findByTestId('browser-state-words')).textContent).toBe(
        "The browser isn't installed on this Mac yet.",
      )
      expect(screen.getByTestId('browser-install').textContent).toBe('Install browser (about 202 MB)')
      expect(screen.queryByTestId('browser-open')).toBeNull()
      expect(screen.queryByText(BROWSER_WORDS.openAgain)).toBeNull()
      expect(screen.getByTestId('browser-state').textContent).not.toContain('Chrome for Testing')
    })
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
    it('a failed install says why in plain words and offers Install browser again', async () => {
      client.fakeBrowser.needInstall(202)
      mount()
      fireEvent.click(await screen.findByTestId('browser-install'))
      await settle()
      act(() => client.fakeBrowser.failInstall(SORRY))
      expect(screen.getByTestId('browser-state-words').textContent).toBe(SORRY)
      expect(screen.getByTestId('browser-install').textContent).toBe('Install browser (about 202 MB)')
    })
    it('for any other reason Open again stays, with no install button', async () => {
      client.fakeBrowser.refuseNext('refused', 'Chrome ended.')
      mount()
      await screen.findByTestId('browser-state-words')
      expect(screen.getByTestId('browser-open').textContent).toBe(BROWSER_WORDS.openAgain)
      expect(screen.queryByTestId('browser-install')).toBeNull()
    })
  })
  it.each(['lag', 'refused', 'ended'] as const)('says why a view closed (%s) and offers Open again', async (why) => {
    await live()
    act(() => client.fakeBrowser.end(why))
    expect(screen.getByTestId('browser-state-words').textContent).toBe(closedWords(why))
    expect(screen.getByTestId('browser-open').textContent).toBe(BROWSER_WORDS.openAgain)
  })
  it('Close ends the view, tells the Mac, and does not open it again by itself', async () => {
    await live()
    fireEvent.click(screen.getByTestId('browser-close'))
    expect(screen.getByTestId('browser-open').textContent).toBe(BROWSER_WORDS.open)
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.close')).toHaveLength(1)
    await settle()
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.open')).toHaveLength(1)
  })
  it('leaving the screen closes the view', async () => {
    const r = mount()
    await screen.findByTestId('browser-bar')
    r.unmount()
    expect(client.fakeBrowser.sent.filter((f) => f.type === 'browser.close')).toHaveLength(1)
  })
})

describe('the bar', () => {
  it('Enter in the address bar sends nav; the page address shows again afterwards', async () => {
    await live()
    const bar = screen.getByTestId('browser-address') as HTMLInputElement
    fireEvent.focus(bar)
    fireEvent.change(bar, { target: { value: 'example.org/docs' } })
    fireEvent.keyDown(bar, { key: 'Enter' })
    await settle()
    expect(inputs()).toEqual([{ type: 'nav', url: 'https://example.org/docs' }])
    expect(bar.value).toBe('https://example.org/docs')
  })
  it('refuses an address that is not a web address, and says so', async () => {
    await live()
    const bar = screen.getByTestId('browser-address') as HTMLInputElement
    fireEvent.focus(bar)
    fireEvent.change(bar, { target: { value: 'javascript:alert(1)' } })
    fireEvent.keyDown(bar, { key: 'Enter' })
    await settle()
    expect(screen.getByRole('alert').textContent).toBe(BROWSER_WORDS.refusedUrl)
    expect(inputs()).toEqual([])
  })
  it('the address bar is 16 px, so a phone does not zoom in', async () => {
    await live()
    expect(screen.getByTestId('browser-address').className).toContain('text-[16px]')
  })
  it('back, forward and reload send their events', async () => {
    await live()
    for (const id of ['browser-back', 'browser-forward', 'browser-reload']) fireEvent.click(screen.getByTestId(id))
    await settle()
    expect(inputs()).toEqual([{ type: 'back' }, { type: 'forward' }, { type: 'reload' }])
  })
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
  it('a double click is count 2, a right click is the right button', async () => {
    await live()
    const stage = screen.getByTestId('browser-stage')
    fireEvent.click(stage, { clientX: 210, clientY: 220, detail: 2 })
    fireEvent.contextMenu(stage, { clientX: 210, clientY: 220 })
    await settle()
    expect(inputs()).toEqual([
      { type: 'click', x: 80, y: 48, button: 'left', count: 2 },
      { type: 'click', x: 80, y: 48, button: 'right', count: 1 },
    ])
  })
  describe('a click made with a modifier held', () => {
    const wholeFrame = (evs: unknown[]) => evs.map((e) => BrowserEvent.safeParse(e).success)
    it('Cmd-click, Shift-click and Ctrl+Alt-click carry the modifiers, on a double, a right and a middle click too', async () => {
      await live()
      const stage = screen.getByTestId('browser-stage')
      const p = { clientX: 210, clientY: 220 }
      fireEvent.click(stage, { ...p, metaKey: true })
      fireEvent.click(stage, { ...p, shiftKey: true, detail: 2 })
      fireEvent.contextMenu(stage, { ...p, ctrlKey: true, altKey: true })
      fireEvent(stage, new MouseEvent('auxclick', { ...p, button: 1, shiftKey: true, bubbles: true, cancelable: true }))
      await settle()
      await settle()
      expect(inputs()).toEqual([
        { type: 'click', x: 80, y: 48, button: 'left', count: 1, mods: ['meta'] },
        { type: 'click', x: 80, y: 48, button: 'left', count: 2, mods: ['shift'] },
        { type: 'click', x: 80, y: 48, button: 'right', count: 1, mods: ['alt', 'ctrl'] },
        { type: 'click', x: 80, y: 48, button: 'middle', count: 1, mods: ['shift'] },
      ])
      expect(wholeFrame(inputs())).toEqual([true, true, true, true])
    })
    it('a click with no modifier has no mods field at all', async () => {
      await live()
      fireEvent.click(screen.getByTestId('browser-stage'), { clientX: 210, clientY: 220 })
      await settle()
      expect(inputs()).toHaveLength(1)
      expect('mods' in (inputs()[0] ?? {})).toBe(false)
    })
    it('a relay that does not list browser-click-mods/1 gets a plain click too (its strict schema would refuse the field)', async () => {
      const c = setup()
      c.store.setState((s) => ({
        ...s,
        relayFeatures: s.relayFeatures.filter((f) => f !== BROWSER_CLICK_MODS_FEATURE),
      }))
      await live(c)
      fireEvent.click(screen.getByTestId('browser-stage'), { clientX: 210, clientY: 220, metaKey: true })
      await settle()
      expect(c.fakeBrowser.inputs.map((i) => i.ev)).toEqual([{ type: 'click', x: 80, y: 48, button: 'left', count: 1 }])
    })
    it('a bridge that does not list browser-click-mods/1 gets a plain click (its strict schema would refuse the field)', async () => {
      const old = oldMac(BROWSER_CLICK_MODS_FEATURE)
      await live(old)
      fireEvent.click(screen.getByTestId('browser-stage'), { clientX: 210, clientY: 220, metaKey: true })
      await settle()
      expect(old.fakeBrowser.inputs.map((i) => i.ev)).toEqual([
        { type: 'click', x: 80, y: 48, button: 'left', count: 1 },
      ])
      expect('mods' in (old.fakeBrowser.inputs[0]?.ev ?? {})).toBe(false)
    })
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
    it('moving the mouse over the page with no button held sends moves, so hover menus work', async () => {
      await live()
      const stage = screen.getByTestId('browser-stage')
      fireEvent.pointerMove(stage, at(210, 220))
      fireEvent.pointerMove(stage, at(230, 220))
      await settle()
      await settle()
      const moves = inputs().filter((e) => e.type === 'move')
      expect(moves.length).toBeGreaterThan(0)
      expect(moves.at(-1)).toEqual({ type: 'move', x: 88, y: 48 })
    })
    it('a press and release without movement is one click and no down or up', async () => {
      await live()
      const stage = screen.getByTestId('browser-stage')
      fireEvent.pointerDown(stage, at(210, 220))
      fireEvent.pointerMove(stage, at(212, 221)) // a shake inside the drag threshold
      fireEvent.pointerUp(stage, at(212, 221))
      fireEvent.click(stage, at(212, 221))
      await settle()
      expect(inputs()).toEqual([{ type: 'click', x: 80, y: 48, button: 'left', count: 1 }])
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
  it('pasting sends the text; Ctrl+V itself is not sent as a key', async () => {
    await live()
    const stage = screen.getByTestId('browser-stage')
    fireEvent.keyDown(stage, { key: 'v', code: 'KeyV', ctrlKey: true })
    fireEvent.paste(stage, { clipboardData: { getData: () => 'pasted' } })
    await settle()
    expect(inputs()).toEqual([{ type: 'text', s: 'pasted' }])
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
