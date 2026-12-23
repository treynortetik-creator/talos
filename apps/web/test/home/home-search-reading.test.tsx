// R2: small daily fixes on Home, Search, Inbox and agent text (audit D28, D29, D20, D19, D27, D34).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { SETUP_DISMISSED_KEY } from '../../src/features/home/SetupCard.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { useNativePush } from '../../src/features/pwa/nativePush.ts'
import { usePushState } from '../../src/features/pwa/push.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { renderMarkdown } from '../../src/lib/markdown.ts'
import { AppErrorBoundary, CHUNK_RELOAD_FLAG, pageReload } from '../../src/ui/ErrorBoundary.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { replayClient } from '../search/replay.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  usePhonePanel.setState({ open: null, path: '', thread: null })
  usePushState.setState({ permission: 'default', busy: false, message: null })
  useNativePush.setState({ view: { kind: 'hidden' }, busy: false, note: null })
})

function Boom({ msg }: { msg: string }): never {
  throw new Error(msg)
}

function Where() {
  const l = useLocation()
  return <p data-testid="where">{l.pathname + l.search}</p>
}

// ---- D28 ----
describe('D28: Home snooze survives leaving the screen', () => {
  const card = () => makeCard({ title: 'Reply to venue' })

  it('a snoozed row is still snoozed after the screen is left and opened again', async () => {
    const client = setup({ cards: [card()] })
    const first = renderWith(<HomeScreen />, client)
    expect(screen.getByRole('tab', { name: 'Needs you (1)' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /More actions for Reply to venue/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    await userEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(screen.getByRole('tab', { name: 'Needs you (0)' })).toBeTruthy()
    first.unmount()
    renderWith(<HomeScreen />, client)
    expect(screen.getByRole('tab', { name: 'Needs you (0)' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Up next (1)' })).toBeTruthy()
  })
})

// ---- D29 ----
describe('D29: Search is easy to reach', () => {
  function mountSearch(url: string) {
    const replay = replayClient()
    const client = Object.assign(createFakeClient(), { search: replay })
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="search" element={<SearchScreen />} />
          </Routes>
          <Where />
        </MemoryRouter>
      </ClientProvider>,
    )
    return replay
  }

  it('/search?q=release runs that search on arrival', async () => {
    const replay = mountSearch('/search?q=release')
    expect(((await screen.findByRole('searchbox', { name: 'Search messages' })) as HTMLInputElement).value).toBe(
      'release',
    )
    await waitFor(() => expect(replay.asked[0]?.q).toBe('release'), { timeout: 3000 })
  })
})

// ---- D19 ----
describe('D19: the setup card', () => {
  // The card now reads the real permission on mount; give the browser one that can still be asked.
  beforeEach(async () => {
    const platform = await import('../../src/lib/platform.ts')
    vi.spyOn(platform, 'getPlatform').mockReturnValue({
      push: { permission: () => 'default', subscribe: async () => null, resubscribe: async () => null },
    } as never)
  })

  it('Not now hides it and stays hidden', async () => {
    const first = renderWith(<HomeScreen />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByTestId('setup-card')).toBeNull()
    expect(localStorage.getItem(SETUP_DISMISSED_KEY)).toBe('1')
    first.unmount()
    renderWith(<HomeScreen />, setup())
    expect(screen.queryByTestId('setup-card')).toBeNull()
  })
})

// ---- D27 ----
describe('D27: one automatic reload on a stale chunk', () => {
  const chunk = 'Failed to fetch dynamically imported module: /assets/x.js'

  it('reloads once, then falls back to the New version screen without looping', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    render(
      <AppErrorBoundary>
        <Boom msg={chunk} />
      </AppErrorBoundary>,
    )
    expect(reload).toHaveBeenCalledTimes(1)
    expect(Number(sessionStorage.getItem(CHUNK_RELOAD_FLAG))).toBeGreaterThan(0)
    cleanup()
    render(
      <AppErrorBoundary>
        <Boom msg={chunk} />
      </AppErrorBoundary>,
    )
    expect(reload).toHaveBeenCalledTimes(1)
    expect(screen.getByText('New version available')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalledTimes(2) // the manual button still works
  })
})

// ---- D34 ----
describe('D34: images in agent text become link chips', () => {
  const dom = (src: string) => new DOMParser().parseFromString(renderMarkdown(src), 'text/html')

  it('an http image is a tappable chip, never an img', () => {
    const d = dom('![a chart of sales](https://cdn.example.com/x.png)')
    expect(d.querySelector('img')).toBeNull()
    const a = d.querySelector('a.md-image-chip')
    expect(a?.getAttribute('href')).toBe('https://cdn.example.com/x.png')
    expect(a?.textContent).toBe('Image: a chart of sales')
    expect(a?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(a?.getAttribute('target')).toBe('_blank')
  })

  it('a tracking pixel with no alt still shows as a chip and loads nothing', () => {
    const d = dom('![](https://t.example.com/p.gif?u=1)')
    expect(d.querySelector('img')).toBeNull()
    expect(d.querySelector('a.md-image-chip')?.textContent).toBe('Image: open')
  })

  it('a hostile or non-http image source gets no href', () => {
    for (const src of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///etc/passwd']) {
      const d = dom(`![x](${src})`)
      expect(d.querySelector('img')).toBeNull()
      const href = d.querySelector('a')?.getAttribute('href') ?? null
      expect(href === null || /^https?:/i.test(href)).toBe(true)
      expect(href ?? '').not.toMatch(/javascript|data:|file:/i)
    }
  })
})
