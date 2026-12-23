// @vitest-environment jsdom
import { DEFAULT_THEME, STOCK_THEMES } from '@talos-app/protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import { applyThemeTokens } from '../src/lib/theme.ts'

const root = () => document.documentElement
beforeEach(() => root().removeAttribute('style'))

describe('applyThemeTokens', () => {
  it('sets the chosen mode colours on the root', () => {
    const t = STOCK_THEMES[1] as (typeof STOCK_THEMES)[number]
    applyThemeTokens(t, 'dark')
    expect(root().style.getPropertyValue('--bg')).toBe(t.dark['--bg'])
    expect(root().style.getPropertyValue('--accent')).toBe(t.dark['--accent'])
  })

  it('never sets a name outside the allowlist, even from a hand-built object', () => {
    const t = structuredClone(DEFAULT_THEME) as unknown as Record<string, Record<string, unknown>>
    t.light['--pattern-meander'] = 'url(https://example.com/x.svg)'
    t.light['--evil'] = '#000000'
    applyThemeTokens(t, 'light')
    expect(root().style.getPropertyValue('--pattern-meander')).toBe('')
    expect(root().style.getPropertyValue('--evil')).toBe('')
    expect(root().style.getPropertyValue('--accent')).toBe(DEFAULT_THEME.light['--accent'])
  })

  it('falls back to the default theme when the theme is invalid', () => {
    const t = structuredClone(DEFAULT_THEME) as unknown as Record<string, Record<string, unknown>>
    t.light['--accent'] = 'url(https://example.com/x.png)'
    t.light['--bg'] = '#000000'
    applyThemeTokens(t, 'light')
    expect(root().style.getPropertyValue('--accent')).toBe(DEFAULT_THEME.light['--accent'])
    expect(root().style.getPropertyValue('--bg')).toBe(DEFAULT_THEME.light['--bg'])
    applyThemeTokens('not a theme', 'dark')
    expect(root().style.getPropertyValue('--bg')).toBe(DEFAULT_THEME.dark['--bg'])
  })
})
