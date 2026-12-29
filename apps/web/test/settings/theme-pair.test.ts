import { STOCK_THEMES } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { stockThemeFromConfig, withStockTheme } from '../../src/lib/theme.ts'

it('keeps both palettes through a settings round trip', () => {
  const original = stockThemeFromConfig('paper')
  expect(original).toBe('paper')
  const pair = withStockTheme(original, 'dark', 'night')
  const saved = stockThemeFromConfig(JSON.parse(JSON.stringify(pair)))
  expect(saved).toMatchObject({
    light: STOCK_THEMES.find((t) => t.name === 'paper')?.light,
    dark: STOCK_THEMES.find((t) => t.name === 'night')?.dark,
  })
  expect(withStockTheme(saved, 'light', 'night')).toBe('night')
})
