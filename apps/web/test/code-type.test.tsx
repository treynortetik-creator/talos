// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const root = () => document.documentElement
beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
})
afterEach(cleanup)

describe('settings control', () => {
  it('changing code size updates the root and leaves the general size alone', async () => {
    const { AppearanceSection } = await import('../src/features/settings/sections.tsx')
    const { default: userEvent } = await import('@testing-library/user-event')
    const { ClientProvider } = await import('../src/lib/client.ts')
    const { createFakeClient } = await import('../src/lib/fakeClient.ts')
    render(
      <ClientProvider client={createFakeClient()}>
        <AppearanceSection readOnly={false} />
      </ClientProvider>,
    )
    await userEvent.selectOptions(screen.getByLabelText('Code size'), '16')
    expect(root().style.getPropertyValue('--code-size')).toBe('16px')
    expect(root().style.fontSize).toBe('')
    await userEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(root().style.getPropertyValue('--code-size')).toBe('')
  })
})
