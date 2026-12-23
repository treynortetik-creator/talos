// @vitest-environment jsdom
// What moved off the phone's header and menu is still reachable.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import { notificationClickTarget } from '../../src/features/pwa/pushLogic.ts'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { SettingsTab } from '../../src/features/threads/overview/SettingsTab.tsx'
import { ThreadList } from '../../src/features/threads/ThreadList.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('max-width'),
    media: q,
    addEventListener() {},
    removeEventListener() {},
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Where() {
  const l = useLocation()
  return <output data-testid="location">{l.pathname + l.search}</output>
}

it.each([
  ['/threads?archived=1', true],
  ['/threads', false],
])('%s opens the archived list: %s', (at, open) => {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    threads: s.threads.map((t) => (t.id === 'general' ? t : { ...t, archived: true })),
  }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path="/threads" element={<ThreadList />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  expect(screen.getByRole('button', { name: /archived/i }).getAttribute('aria-expanded')).toBe(String(open))
})

it.each([
  ['/threads?archived=1', () => screen.findByRole('button', { name: /archived/i, expanded: true })],
  ['/files?t=general&path=a.md', () => screen.findByTestId('thread-files')],
  ['/memory', () => screen.findByRole('heading', { name: /nyx/i })],
  ['/settings?section=report#settings-nyx', () => screen.findByTestId('settings-row-report-bug')],
  ['/t/general', () => screen.findByTestId('thread-screen')],
])('a tapped notification for %s lands on that screen', async (to, shows) => {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    threads: s.threads.map((t) => (t.id === 'general' ? t : { ...t, archived: true })),
  }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[notificationClickTarget('', { navigate: to } as never, 'https://talos.example')]}>
        <Routes>
          <Route path="/threads" element={<ThreadList />} />
          <Route path="/files" element={<ThreadFilesScreen />} />
          <Route path="/memory" element={<MemoryScreen />} />
          <Route path="/settings" element={<SettingsScreen />} />
          <Route path="/t/:thread" element={<ThreadScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  expect(await shows()).toBeTruthy()
})

it("thread settings' Search this thread still goes to the search", () => {
  const client = setup()
  const thread = client.store.getState().threads.find((t) => t.id === 'general')
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <SettingsTab thread={thread as never} form={{ threads: [], apply: vi.fn(), system: false } as never} />
        <Where />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Search this thread' }))
  expect(screen.getByTestId('location').textContent).toContain('/search?thread=general')
})
