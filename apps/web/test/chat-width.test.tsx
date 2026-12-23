// @vitest-environment jsdom
// gate-reads: apps/web/src/*

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ChatWidthRow } from '../src/features/settings/ChatWidthRow.tsx'
import { CHAT_WIDTH_KEY, getChatWidth } from '../src/lib/chatWidth.ts'
import { applyTheme } from '../src/lib/theme.ts'

const root = () => document.documentElement
beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
})
afterEach(cleanup)

describe('chat width', () => {
  it('survives a reload: applyTheme paints a stored width, and junk in storage reads as comfortable', () => {
    localStorage.setItem(CHAT_WIDTH_KEY, 'full')
    applyTheme()
    expect(root().style.getPropertyValue('--chat-w')).toBe('100%')
    localStorage.setItem(CHAT_WIDTH_KEY, 'huge')
    expect(getChatWidth()).toBe('comfortable')
  })

  it('Settings shows three widths and picking one applies it', () => {
    render(<ChatWidthRow />)
    expect(screen.getAllByRole('radio').map((r) => (r.parentElement as HTMLElement).textContent)).toEqual([
      'Comfortable',
      'Wide',
      'Full width',
    ])
    fireEvent.click(screen.getByRole('radio', { name: 'Full width' }))
    expect(getChatWidth()).toBe('full')
  })
})
