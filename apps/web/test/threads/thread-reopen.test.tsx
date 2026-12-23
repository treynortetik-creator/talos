// What may move a reader who scrolled up: opening the thread again does, and nothing else that changes the address or the history
// under it. jsdom has no layout, so the heights and the scrollTop clamp are modelled by hand.
import { composePermissionCard, newId } from '@talos-app/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrowserRouter, type NavigateFunction, NavLink, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runAction } from '../../src/features/palette/actions.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { openPath } from '../../src/lib/openPath.ts'
import { opensHere } from '../../src/lib/threadOpens.ts'
import { setup } from '../cards/helpers.tsx'

const HEIGHT = 3000
const VIEW = 400
const END = HEIGHT - VIEW
let top = 0
const isBox = (el: HTMLElement) => el.dataset?.testid === 'timeline'

beforeEach(() => {
  top = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const proto = HTMLElement.prototype
  vi.spyOn(proto, 'scrollHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? HEIGHT : 0) as never
  })
  vi.spyOn(proto, 'clientHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? VIEW : 0) as never
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isBox(this) ? top : 0
    },
    set(this: HTMLElement, v: number) {
      if (isBox(this)) top = Math.max(0, Math.min(v, END))
    },
  })
})
afterEach(() => {
  delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

const frames = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
  })

/** A thread with a picture and a permission card, whose owner has scrolled up to 1000. */
async function reading() {
  window.history.replaceState(null, '', '/t/general')
  const card = composePermissionCard({
    request: { request_id: 'abcde', tool_name: 'Bash', description: 'Push', input_preview: '{"command": "git push"}' },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4G0',
    thread_id: 'general',
    now: Date.now(),
    client_version: '2.1.312',
  })
  const client = setup({ cards: [card] })
  await client.sendMessage({
    threadId: 'general',
    text: 'Photo',
    attachments: [
      {
        name: 'photo.png',
        kind: 'image',
        mime: 'image/png',
        role: 'attachment',
        size: 10,
        media_id: newId('md'),
        sha256: 'a'.repeat(64),
      },
    ],
  })
  render(
    <ClientProvider client={client}>
      <BrowserRouter>
        <Beside />
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
        </Routes>
      </BrowserRouter>
    </ClientProvider>,
  )
  const box = await screen.findByTestId('timeline')
  await screen.findByTestId('permission-open')
  await frames()
  expect(top).toBe(END)
  fireEvent.wheel(box, { deltaY: -1600 })
  top = 1000
  fireEvent.scroll(box)
}
let nav: NavigateFunction
function Beside() {
  nav = useNavigate()
  return (
    <NavLink to="/t/general" onClick={opensHere('/t/general')}>
      The row
    </NavLink>
  )
}

it.each([
  ['a picture', () => screen.getByRole('button', { name: 'Open image photo.png' }), 'image-viewer', 'Close'],
  ['the Details of a card', () => screen.getByTestId('permission-open'), 'approval-sheet', 'approval-close'],
])('opening and closing %s keeps the place', async (_what, opener, sheet, close) => {
  await reading()
  const from = opener()
  const focus = vi.spyOn(from, 'focus')
  fireEvent.click(from)
  await screen.findByTestId(sheet)
  await frames()
  expect(top).toBe(1000)
  fireEvent.click(screen.queryByTestId(close) ?? screen.getByRole('button', { name: close }))
  await waitFor(() => expect(screen.queryByTestId(sheet)).toBeNull())
  await frames()
  expect(top).toBe(1000)
  // the browser scrolls a control into view when it takes focus back, unless told not to
  for (const [options] of focus.mock.calls) expect(options).toEqual({ preventScroll: true })
})

// what a sheet, a pane or a filter added later may do to the address
it.each<[string, () => unknown]>([
  ['an entry with a state', () => nav('/t/general', { state: { someSheet: true } })],
  ['an entry without one', () => nav('/t/general')],
  ['a replaced entry', () => nav('/t/general', { replace: true, state: { q: 'x' } })],
  ['a search param', () => nav('/t/general?pane=files')],
  ['a hash', () => nav('/t/general#part')],
])('%s at the same thread keeps the place, and so does going back', async (_what, change) => {
  await reading()
  window.history.pushState(null, '', '/t/general') // so that Back stays on this thread
  await act(async () => void change())
  await frames()
  expect(top).toBe(1000)
  await act(async () => void nav(-1))
  await frames()
  expect(top).toBe(1000)
})

it.each<[string, () => unknown]>([
  ['its row', () => fireEvent.click(screen.getByText('The row'))],
  ['a notification or the Mac shell', () => openPath('/t/general')],
  [
    'its shortcut',
    () => runAction({ kind: 'thread', index: 0 }, { nav, threads: [{ id: 'general', name: 'General' }] } as never),
  ],
])('opening the thread again with %s goes to the end, each time', async (_what, open) => {
  await reading()
  for (let i = 0; i < 2; i++) {
    top = 1000
    await act(async () => void open())
    await frames()
    expect(top).toBe(END)
  }
})

it('opening its row in another tab leaves this one where it is', async () => {
  await reading()
  fireEvent.click(screen.getByText('The row'), { metaKey: true })
  await frames()
  expect(top).toBe(1000)
})
