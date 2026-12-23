// @vitest-environment jsdom
// Settings > Appearance > Theme: the owner picks one of the five stock themes. The pick is written to the owner's config
// (so every device follows) and applied at once; Default goes back to talos. Light/dark/system stays a per-device choice.
import { STOCK_THEMES } from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ThemeSync } from '../../src/features/settings/ThemeSync.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { setStockTheme } from '../../src/lib/theme.ts'

const root = () => document.documentElement
const accent = () => root().style.getPropertyValue('--accent')
const paper = STOCK_THEMES.find((t) => t.name === 'paper') as (typeof STOCK_THEMES)[number]
const hearth = STOCK_THEMES.find((t) => t.name === 'hearth') as (typeof STOCK_THEMES)[number]

beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
  root().removeAttribute('data-theme')
  setStockTheme('talos')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mount(initial?: string, features?: (all: string[]) => string[]) {
  const client = createFakeClient()
  if (features)
    client.store.setState((s) => ({ presence: { ...s.presence, features: features(s.presence.features ?? []) } }))
  if (initial) client.store.setState((s) => ({ config: s.config && { ...s.config, theme: initial as never } }))
  render(
    <ClientProvider client={client}>
      <ThemeSync />
      <AppearanceSection readOnly={false} />
    </ClientProvider>,
  )
  return client
}

describe('theme picker', () => {
  it('choosing Paper changes the computed --accent at once and writes it to the config', async () => {
    const client = mount()
    expect(accent()).toBe('')
    await userEvent.click(screen.getByRole('radio', { name: 'Paper' }))
    expect(accent()).toBe(paper.light['--accent'])
    await waitFor(() => expect(client.store.getState().config?.theme).toBe('paper'))
    expect(screen.getByRole('radio', { name: 'Paper' }).getAttribute('aria-checked')).toBe('true')
    await userEvent.click(screen.getByRole('radio', { name: 'Hearth' }))
    expect(accent()).toBe(hearth.light['--accent'])
    await waitFor(() => expect(client.store.getState().config?.theme).toBe('hearth'))
  })

  it('a theme that arrives in the config (another device chose it) is applied here', async () => {
    const client = mount()
    act(() => client.store.setState((s) => ({ config: s.config && { ...s.config, theme: 'hearth' as never } })))
    await waitFor(() => expect(accent()).toBe(hearth.light['--accent']))
    act(() => client.store.setState((s) => ({ config: s.config && { ...s.config, theme: undefined } })))
    await waitFor(() => expect(accent()).toBe(''))
  })

  it('a real refusal (config_field_forbidden) puts the previous theme back and says so', async () => {
    const client = mount()
    client.failNextPatchWith('config_field_forbidden')
    await userEvent.click(screen.getByRole('radio', { name: 'Paper' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(accent()).toBe('')
    expect(screen.getByRole('radio', { name: 'Talos' }).getAttribute('aria-checked')).toBe('true')
  })
})
