// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ThemeSync } from '../../src/features/settings/ThemeSync.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { getStockTheme, pickStockTheme } from '../../src/lib/theme.ts'

const root = () => document.documentElement
beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
  pickStockTheme('talos')
})
afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

it('follows another tab going back to Talos (the stock-theme key removed)', () => {
  render(
    <ClientProvider client={createFakeClient()}>
      <ThemeSync />
      <AppearanceSection readOnly={false} />
    </ClientProvider>,
  )
  act(() => pickStockTheme('paper')) // this tab shows Paper
  expect(root().style.getPropertyValue('--accent')).not.toBe('')
  // another tab picks Talos: it removes the key, and this tab gets a storage event
  localStorage.removeItem('talos-stock-theme')
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'talos-stock-theme', newValue: null }))
  })
  expect(screen.getByRole('radio', { name: 'Talos' }).getAttribute('aria-checked')).toBe('true')
  expect(root().style.getPropertyValue('--accent')).toBe('')
})

it('keeps this tab pick when storage refuses the write (quota full)', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError')
  })
  pickStockTheme('paper')
  expect(getStockTheme()).toBe('paper')
})

it('goes back to following storage once a write succeeds again', () => {
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError')
  })
  pickStockTheme('paper')
  spy.mockRestore()
  pickStockTheme('hearth')
  localStorage.removeItem('talos-stock-theme')
  expect(getStockTheme()).toBe('talos')
})
