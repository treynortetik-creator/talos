// The one thing about colours the Mac app is told: the name of a built-in theme. A custom theme is sent as the built-in
// nearest to it in that mode, judged by its background and accent; its own name and colours stay on the page.
import { STOCK_THEME_IDS, STOCK_THEMES, type StockThemeId, type Theme, type ThemeMode } from '@talos-app/protocol'
import type { AppliedTheme } from '../../../lib/theme.ts'

const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
const apart = (a: string, b: string) => {
  const other = channels(b)
  return channels(a).reduce((sum, v, i) => sum + (v - (other[i] as number)) ** 2, 0)
}

export function builtinThemeName(applied: AppliedTheme, mode: ThemeMode): StockThemeId {
  if (typeof applied === 'string') return applied
  const far = (t: Theme) =>
    apart(t[mode]['--bg'], applied[mode]['--bg']) + apart(t[mode]['--accent'], applied[mode]['--accent'])
  let best: StockThemeId = 'talos'
  let score = Number.POSITIVE_INFINITY
  for (const id of STOCK_THEME_IDS) {
    const theme = STOCK_THEMES.find((t) => t.name === id)
    if (theme && far(theme) < score) {
      best = id
      score = far(theme)
    }
  }
  return best
}
