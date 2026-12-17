// At Largest text the thread header must give up its pane buttons (they move into the thread menu) at a wider header than at
// Default: the same pixels hold less. The 704 px threshold ignored the text size, so a 1024 pt window kept a wide Library button
// and cut a short name to "GEN…" (#1746).
import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PANES_QUERY } from '../../src/features/panes/Panes.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { setTextSize } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/lib/native/shell.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () => ({ kind: 'desktop' }),
}))

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === PANES_QUERY,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      cb: (entries: unknown[]) => void
      constructor(cb: (entries: unknown[]) => void) {
        this.cb = cb
      }
      observe() {
        this.cb([])
      }
      disconnect() {}
      unobserve() {}
    },
  )
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(780)
})
afterEach(() => {
  setTextSize('default')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const narrowViewport = () =>
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))

const open = () => renderWith(<ThreadScreen />, setup(), '/t/general', '/t/:thread')

it('keeps the pane buttons at Default text with 780 px of header', () => {
  open()
  expect(screen.getByRole('toolbar')).toBeTruthy()
})

it('moves the pane buttons into the menu at Largest text with the same 780 px', () => {
  setTextSize('largest')
  open()
  expect(screen.queryByRole('toolbar')).toBeNull()
})

it('below the pane column width, Largest text leaves the Library button as an icon with no visible label', () => {
  narrowViewport()
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  setTextSize('largest')
  open()
  const btn = screen.getByRole('button', { name: /^Library$/ })
  expect(btn.textContent).toBe('')
})

it('below the pane column width at Default text, the Library button keeps its label', () => {
  narrowViewport()
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(780)
  open()
  expect(screen.getByRole('button', { name: /^Library$/ }).textContent).toContain('Library')
})

it('a text size change without any header resize is picked up', () => {
  open()
  expect(screen.getByRole('toolbar')).toBeTruthy()
  act(() => setTextSize('largest'))
  expect(screen.queryByRole('toolbar')).toBeNull()
})

it('with the pane column, Largest text puts the pane rows in the thread menu', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(780)
  setTextSize('largest')
  open()
  await userEvent.click(screen.getByRole('button', { name: 'Thread menu' }))
  expect(screen.getByTestId('thread-menu-pane-library')).toBeTruthy()
})

it('below the pane column width, Largest text adds no pane rows to the thread menu: they would open nothing there', async () => {
  narrowViewport()
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  setTextSize('largest')
  open()
  await userEvent.click(screen.getByRole('button', { name: 'Thread menu' }))
  expect(screen.getByRole('menu')).toBeTruthy()
  expect(screen.queryByTestId('thread-menu-pane-library')).toBeNull()
})
