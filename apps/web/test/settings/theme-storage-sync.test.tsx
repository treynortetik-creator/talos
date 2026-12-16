// @vitest-environment jsdom
// Appearance is a device setting kept in localStorage. Another tab writing it must repaint this tab's root, not only
// change what the radio reads (#933).
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ThemeSync } from '../../src/features/settings/ThemeSync.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { pickStockTheme } from '../../src/lib/theme.ts'

const root = () => document.documentElement

beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
  root().removeAttribute('data-theme')
  pickStockTheme('talos')
})
afterEach(cleanup)

/** What another tab does: writes storage, and this tab is told by an event (jsdom does not fire it for same-window writes). */
function otherTabWrites(key: string, value: string | null) {
  if (value === null) localStorage.removeItem(key)
  else localStorage.setItem(key, value)
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }))
  })
}

describe('text size and mode written by another tab', () => {
  it('repaints the root font size and the radio together', () => {
    render(
      <ClientProvider client={createFakeClient()}>
        <ThemeSync />
        <AppearanceSection readOnly={false} />
      </ClientProvider>,
    )
    expect(root().style.fontSize).toBe('')
    otherTabWrites('talos-text-size', 'largest')
    expect(root().style.fontSize).toBe('150%')
    expect((screen.getByRole('radio', { name: 'Largest' }) as HTMLInputElement).checked).toBe(true)
    otherTabWrites('talos-text-size', null)
    expect(root().style.fontSize).toBe('')
  })

  it('follows a light or dark choice from another tab', () => {
    render(
      <ClientProvider client={createFakeClient()}>
        <ThemeSync />
      </ClientProvider>,
    )
    otherTabWrites('talos-theme', 'dark')
    expect(root().dataset.theme).toBe('dark')
  })

  it('ignores storage keys that are not appearance', () => {
    render(
      <ClientProvider client={createFakeClient()}>
        <ThemeSync />
      </ClientProvider>,
    )
    root().style.fontSize = '120%'
    otherTabWrites('talos-something-else', 'x')
    expect(root().style.fontSize).toBe('120%')
  })
})
