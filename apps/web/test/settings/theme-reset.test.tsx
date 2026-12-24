// @vitest-environment jsdom
// The way back from a theme the owner cannot read: `?theme=default`. It
// repaints THIS device only. It never writes the config, and it leaves nothing behind that could write it later.
import { STOCK_THEMES } from '@talos-app/protocol'
import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { getStockTheme, pickStockTheme, resetThemeFromUrl, setStockTheme } from '../../src/lib/theme.ts'

const root = () => document.documentElement
const accent = () => root().style.getPropertyValue('--accent')
const byName = (n: string) => STOCK_THEMES.find((t) => t.name === n) as (typeof STOCK_THEMES)[number]
const hearth = byName('hearth')
const resetKeys = () => Object.keys(localStorage).filter((k) => /reset/i.test(k))

beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
  pickStockTheme('talos')
  history.replaceState(null, '', '/')
})
afterEach(cleanup)

describe('?theme=default', () => {
  it('shows talos at once and takes the parameter out of the address', () => {
    setStockTheme('hearth')
    expect(accent()).toBe(hearth.light['--accent'])
    history.replaceState(null, '', '/settings?theme=default&x=1#a')
    resetThemeFromUrl()
    expect(getStockTheme()).toBe('talos')
    expect(accent()).toBe('')
    expect(location.pathname + location.search + location.hash).toBe('/settings?x=1#a')
  })
})

describe('sign-in screen', () => {
  it('the address puts talos back on this device without writing anything', async () => {
    setStockTheme('hearth')
    const client = createFakeClient()
    const patch = vi.spyOn(client, 'patchConfig')
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter>
            <LoginPage />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    history.replaceState(null, '', '/login?theme=default')
    resetThemeFromUrl()
    expect(getStockTheme()).toBe('talos')
    expect(accent()).toBe('')
    expect(patch).not.toHaveBeenCalled()
    expect(resetKeys()).toEqual([])
  })
})
