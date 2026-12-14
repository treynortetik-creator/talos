// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CodeView } from '../src/features/files/CodeView.tsx'
import {
  applyTheme,
  getCodeFont,
  getCodeSize,
  resetCodeType,
  setCodeFont,
  setCodeSize,
  setTextSize,
} from '../src/lib/theme.ts'

const root = () => document.documentElement
beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
})
afterEach(cleanup)

describe('code typography', () => {
  it('defaults to nothing set, so code keeps the stock mono at the stock size', () => {
    applyTheme()
    expect(getCodeFont()).toBe('default')
    expect(getCodeSize()).toBe(12)
    expect(root().style.getPropertyValue('--code-font')).toBe('')
    expect(root().style.getPropertyValue('--code-size')).toBe('')
  })

  it('a code font and size land on the root without touching the general text size', () => {
    setTextSize('large')
    setCodeFont('menlo')
    setCodeSize(16)
    expect(root().style.getPropertyValue('--code-font')).toContain('Menlo')
    expect(root().style.getPropertyValue('--code-size')).toBe('16px')
    expect(root().style.fontSize).toBe('115%')
    expect(getCodeSize()).toBe(16)
  })

  it('reset puts both back', () => {
    setCodeFont('menlo')
    setCodeSize(16)
    resetCodeType()
    expect(getCodeFont()).toBe('default')
    expect(getCodeSize()).toBe(12)
    expect(root().style.getPropertyValue('--code-size')).toBe('')
  })

  it('ignores a size outside the offered range', () => {
    localStorage.setItem('talos-code-size', '400')
    expect(getCodeSize()).toBe(12)
  })

  it('CodeView takes the code font and size', () => {
    render(<CodeView text={'a\nb'} />)
    const box = screen.getByTestId('code-view')
    expect(box.style.fontFamily).toContain('--code-font')
    expect(box.style.fontSize).toContain('--code-size')
  })
})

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
