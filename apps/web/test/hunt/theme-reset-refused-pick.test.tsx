// @vitest-environment jsdom
import { STOCK_THEMES } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { ThemeSync } from '../../src/features/settings/ThemeSync.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { pickStockTheme, resetStockTheme } from '../../src/lib/theme.ts'

const root = () => document.documentElement
const accent = () => root().style.getPropertyValue('--accent')
const hearth = STOCK_THEMES.find((t) => t.name === 'hearth') as (typeof STOCK_THEMES)[number]
const mine = () => ({ ...structuredClone(hearth), name: 'mine' })

beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
  pickStockTheme('talos')
})
afterEach(cleanup)

it('a refused pick after "Reset theme" leaves this device in its reset', async () => {
  const client = createFakeClient()
  client.store.setState((s) => ({ config: s.config && { ...s.config, theme: mine() as never } }))
  resetStockTheme()
  render(
    <ClientProvider client={client}>
      <ThemeSync />
      <AppearanceSection readOnly={false} />
    </ClientProvider>,
  )
  expect(accent()).toBe('')
  client.failNextPatchWith('config_conflict')
  await userEvent.click(screen.getByRole('radio', { name: 'Paper' }))
  await screen.findByRole('alert')
  expect(accent()).toBe('')
  act(() => client.store.setState((s) => ({ config: s.config && { ...s.config, theme: mine() as never } })))
  await new Promise((r) => setTimeout(r, 30))
  expect(accent()).not.toBe(hearth.light['--accent'])
})
