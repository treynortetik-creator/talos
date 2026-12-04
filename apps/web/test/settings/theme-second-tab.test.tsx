// @vitest-environment jsdom
// A second tab: the first tab writes the shared storage and repaints itself. The config's synced theme must still repaint the
// second tab, which compares with what IT has painted, not with the shared storage.
import { STOCK_THEMES } from '@talos-app/protocol'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeSync } from '../../src/features/settings/ThemeSync.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { applyTheme, pickStockTheme } from '../../src/lib/theme.ts'

const root = () => document.documentElement
const accent = () => root().style.getPropertyValue('--accent')
const paper = STOCK_THEMES.find((t) => t.name === 'paper') as (typeof STOCK_THEMES)[number]

beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
  root().dataset.theme = 'light'
  pickStockTheme('talos')
})
afterEach(cleanup)

describe('a second tab on a synced theme', () => {
  it('repaints although the shared storage already holds the new theme', () => {
    const client = createFakeClient()
    render(
      <ClientProvider client={client}>
        <ThemeSync />
      </ClientProvider>,
    )
    expect(accent()).toBe('') // this tab paints talos
    // the other tab picked paper: it wrote the shared storage (and painted its own document, not this one)
    localStorage.setItem('talos-stock-theme', 'paper')
    act(() => client.store.setState((s) => ({ config: s.config && { ...s.config, theme: 'paper' as never } })))
    expect(accent()).toBe(paper.light['--accent'])
    applyTheme()
    expect(accent()).toBe(paper.light['--accent'])
  })

  it('a tab that has never painted does not count talos as applied', async () => {
    vi.resetModules()
    const fresh = await import('../../src/lib/theme.ts')
    expect(fresh.isStockThemeApplied('talos')).toBe(false)
  })
})
