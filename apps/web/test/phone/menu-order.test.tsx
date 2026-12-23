// @vitest-environment jsdom
// The owner's order for the phone menu and the sidebar: four icons at the top, threads in the middle, places at the foot.
import { cleanup, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBellStore } from '../../src/features/bell/store.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const media = (phone: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: phone && query.includes('max-width'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
})
afterEach(() => {
  cleanup()
  setSidebarCollapsed(false)
  usePhonePanel.getState().set(null)
  vi.unstubAllGlobals()
})

function draw(node: React.ReactNode, over: { unread?: Record<string, number>; cardIn?: string } = {}) {
  const client = setup({ cards: [makeCard(over.cardIn ? { thread_id: over.cardIn } : {})] })
  client.store.setState((s) => ({ ...s, statuses: {}, unread: over.unread ?? { general: 1 }, workers: undefined }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </ClientProvider>,
  )
}

/** Each named control comes after the one before it on the page. */
function inOrder(els: HTMLElement[]) {
  for (let i = 1; i < els.length; i++)
    expect(
      (els[i - 1] as HTMLElement).compareDocumentPosition(els[i] as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING,
      `item ${i}`,
    ).toBeTruthy()
}

const top = (scope: ReturnType<typeof within>) => [
  scope.getByRole('button', { name: 'Waiting for you, 1' }),
  scope.getByRole('button', { name: 'Search threads' }),
  scope.getByRole('button', { name: 'Add a thread' }),
  scope.getByRole('button', { name: 'Manage threads' }),
]

it('phone menu: bell, search, plus, pencil; then threads and Mark all read; then Schedules to Settings', () => {
  media(true)
  usePhonePanel.getState().set('menu')
  draw(<PhoneChrome />)
  const menu = within(screen.getByTestId('phone-menu'))
  const icons = top(menu)
  inOrder(icons)
  expect(new Set(icons.map((b) => b.parentElement)).size).toBeLessThanOrEqual(2)
  const foot = [/^Schedules/, /Settings/].map((name) => menu.getByRole('link', { name }))
  inOrder([icons[3] as HTMLElement, menu.getByRole('button', { name: 'Mark all read' }), ...foot])
  const block = (foot[1] as HTMLElement).parentElement as HTMLElement
  expect(block.contains(foot[0] as HTMLElement)).toBe(true)
  const shown = [...block.querySelectorAll('a')].map((a) => a.textContent?.trim())
  const order = ['Schedules', 'Driving screen', 'Terminal', 'Browser', 'Settings']
  expect(shown).toEqual(order.filter((n) => shown.includes(n)))
  // no row for either: the bell is an icon only
  expect(menu.queryByText('Needs you')).toBeNull()
  expect(menu.queryByText('Waiting for you')).toBeNull()
  expect(menu.queryByRole('link', { name: /Needs you/ })).toBeNull()
})

it('sidebar: bell, search, plus, pencil, and no Needs you or Waiting for you row', () => {
  media(false)
  draw(<Sidebar />)
  const bar = within(screen.getByRole('complementary', { name: 'Sidebar' }))
  inOrder(top(bar))
  expect(bar.queryByText('Needs you')).toBeNull()
  expect(bar.queryByText('Waiting for you')).toBeNull()
})
