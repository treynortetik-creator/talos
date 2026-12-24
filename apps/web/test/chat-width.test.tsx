// @vitest-environment jsdom
// gate-reads: apps/web/src/*

import { beforeEach, describe, expect, it } from 'vitest'
import { CHAT_WIDTH_KEY, getChatWidth } from '../src/lib/chatWidth.ts'
import { applyTheme } from '../src/lib/theme.ts'

const root = () => document.documentElement
beforeEach(() => {
  localStorage.clear()
  root().removeAttribute('style')
})

describe('chat width', () => {
  it('survives a reload: applyTheme paints a stored width, and junk in storage reads as comfortable', () => {
    localStorage.setItem(CHAT_WIDTH_KEY, 'full')
    applyTheme()
    expect(root().style.getPropertyValue('--chat-w')).toBe('100%')
    localStorage.setItem(CHAT_WIDTH_KEY, 'huge')
    expect(getChatWidth()).toBe('comfortable')
  })
})
