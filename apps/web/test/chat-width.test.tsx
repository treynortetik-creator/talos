// @vitest-environment jsdom
// gate-reads: apps/web/src/*

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAction } from '../src/features/palette/actions.ts'
import { ChatWidthRow } from '../src/features/settings/ChatWidthRow.tsx'
import { CHAT_WIDTH_KEY, cycleChatWidth, getChatWidth, headerEndPad, setChatWidth } from '../src/lib/chatWidth.ts'
import { DEFAULT_KEYMAP } from '../src/lib/keymap.ts'
import { applyTheme, isAppearanceKey, repaintFromStorage } from '../src/lib/theme.ts'

const root = () => document.documentElement
beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
})
afterEach(cleanup)

describe('chat width', () => {
  it('is comfortable by default and leaves the root alone', () => {
    applyTheme()
    expect(getChatWidth()).toBe('comfortable')
    expect(root().style.getPropertyValue('--chat-w')).toBe('')
  })

  it('wide and full set the column width on the root and persist; comfortable clears both', () => {
    setChatWidth('wide')
    expect(root().style.getPropertyValue('--chat-w')).toBe('1100px')
    expect(localStorage.getItem(CHAT_WIDTH_KEY)).toBe('wide')
    setChatWidth('full')
    expect(root().style.getPropertyValue('--chat-w')).toBe('100%')
    setChatWidth('comfortable')
    expect(root().style.getPropertyValue('--chat-w')).toBe('')
    expect(localStorage.getItem(CHAT_WIDTH_KEY)).toBeNull()
  })

  it('survives a reload: applyTheme paints a stored width, and junk in storage reads as comfortable', () => {
    localStorage.setItem(CHAT_WIDTH_KEY, 'full')
    applyTheme()
    expect(root().style.getPropertyValue('--chat-w')).toBe('100%')
    localStorage.setItem(CHAT_WIDTH_KEY, 'huge')
    expect(getChatWidth()).toBe('comfortable')
  })

  it('cycles comfortable, wide, full, back to comfortable', () => {
    expect([cycleChatWidth(), cycleChatWidth(), cycleChatWidth()]).toEqual(['wide', 'full', 'comfortable'])
  })

  it('a change made in another tab repaints this one', () => {
    expect(isAppearanceKey(CHAT_WIDTH_KEY)).toBe(true)
    localStorage.setItem(CHAT_WIDTH_KEY, 'wide')
    repaintFromStorage()
    expect(root().style.getPropertyValue('--chat-w')).toBe('1100px')
  })

  it('the palette has a Chat width command with no chord, and running it cycles the width', () => {
    const entry = DEFAULT_KEYMAP.find((e) => e.id === 'chatWidth')
    expect(entry?.chord).toBeNull()
    expect(entry?.label).toBe('Change chat width')
    runAction(entry!.act, {} as never)
    expect(getChatWidth()).toBe('wide')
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

describe('chat width wiring', () => {
  const src = (p: string) => readFileSync(resolve(__dirname, '../src', p), 'utf8')
  it('the thread column in Shell and the Composer both take their width from --chat-w', () => {
    expect(src('Shell.tsx')).toContain("inThread ? 'max-w-[var(--chat-w,760px)]'")
    expect(src('features/composer/Composer.tsx')).toContain('max-w-[var(--chat-w,760px)]')
  })
  it('ThreadScreen renders the header toggle and sizes the header by width', () => {
    const t = src('features/threads/ThreadScreen.tsx')
    expect(t).toContain('<ChatWidthButton />')
    expect(t).toContain('headerEndPad(chatWidth)')
  })
  it('keeps room for the usage chip at Wide and Full, drops it only at Comfortable on a big column', () => {
    expect(headerEndPad('comfortable')).toContain('@min-[64rem]:pr-2')
    expect(headerEndPad('wide')).toBe('pr-32')
    expect(headerEndPad('full')).toBe('pr-32')
  })
})
