// WP-V0 web seams: featureState, Cmd+K, v2 routes + placeholders, the ?m= switch, the fake Search/Memory clients, and
// ready.features -> ClientState.relayFeatures.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { useGlobalKeys } from '../../src/lib/useKeyboard.ts'

afterEach(cleanup)

function Keys({ onAction, mac }: { onAction: (id: string) => void; mac: boolean }) {
  useGlobalKeys({ onAction: (e) => onAction(e.id) }, { mac })
  return null
}
describe('Cmd+K', () => {
  const press = (init: KeyboardEventInit) =>
    window.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...init }))
  it('Cmd+K opens the palette on a Mac and Ctrl+K elsewhere; Cmd+Shift+K is no longer a chord', () => {
    const onAction = vi.fn()
    const off = render(<Keys onAction={onAction} mac />)
    press({ code: 'KeyK', key: 'k', metaKey: true })
    press({ code: 'KeyK', key: 'k', ctrlKey: true })
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(['palette'])
    press({ code: 'KeyK', key: 'K', metaKey: true, shiftKey: true })
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(['palette'])
    press({ code: 'KeyK', key: 'k', metaKey: true, altKey: true })
    expect(onAction).toHaveBeenCalledTimes(1)
    off.unmount()
    render(<Keys onAction={onAction} mac={false} />)
    press({ code: 'KeyK', key: 'k', ctrlKey: true })
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(['palette', 'palette'])
  })
})

describe('routes (fake mode, real App)', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_FAKE', '1')
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  })
  afterEach(() => vi.unstubAllEnvs())

  async function mount(url: string, opts: { macOffline?: boolean } = {}) {
    window.history.pushState({}, '', url)
    const { App } = await import('../../src/App.tsx')
    const { createMemoryStorage } = await import('../../src/lib/storage.ts')
    render(<App client={createFakeClient(opts)} storage={createMemoryStorage()} />)
  }

  it('health and share work with the Mac offline (no "Needs your Mac")', async () => {
    await mount('/share', { macOffline: true })
    // WP-V4 replaced the placeholder with the real /share page
    expect(await screen.findByRole('heading', { name: /^Share to /, level: 1 })).toBeTruthy()
    expect(screen.queryByText(/Needs your Mac/)).toBeNull()
  })

  it('search shows "Needs your Mac" when the Mac is offline', async () => {
    await mount('/search', { macOffline: true })
    expect(await screen.findByText(/Needs your Mac/)).toBeTruthy()
  })

  it('/t/general?m=<valid id> renders ContextView and Jump to latest drops ?m', async () => {
    await mount('/t/general?m=m_01JBF3V7Q8K2M4N6P8R0S2T4AA')
    expect(await screen.findByText(/^From General, /)).toBeTruthy()
    expect(screen.queryByTestId('thread-screen')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
    await waitFor(() => expect(window.location.search).toBe(''))
    expect(await screen.findByTestId('thread-screen')).toBeTruthy()
  })
})
