// What the palette offers for looks: the pages (Theme, Text size, Code font, Code size) and their choices. Pure.
// Each choice sets the same thing its Settings control sets; the palette applies it (see Palette.tsx).
import { STOCK_THEME_IDS, type StockThemeId } from '@talos-app/protocol'
import { CODE_FONTS, CODE_SIZES, type CodeFont, type TextSize, type ThemeChoice } from '../../lib/theme.ts'
import type { PalettePage } from './store.ts'
import { PALETTE_TEXT } from './text.ts'

export type AppearanceSet =
  | { what: 'theme'; value: ThemeChoice }
  | { what: 'stockTheme'; value: StockThemeId }
  | { what: 'textSize'; value: TextSize }
  | { what: 'codeFont'; value: CodeFont }
  | { what: 'codeSize'; value: number }

export type AppearanceNow = {
  theme: ThemeChoice
  stockTheme: StockThemeId | 'custom'
  textSize: TextSize
  codeFont: CodeFont
  codeSize: number
  /** Stock themes this Mac can apply. */
  stockIds?: readonly StockThemeId[]
}

export type AppearanceChoice = {
  id: string
  label: string
  page: Exclude<PalettePage, 'root'>
  set: AppearanceSet
  current: boolean
}

export const PAGE_ENTRIES: ReadonlyArray<{ page: Exclude<PalettePage, 'root'>; label: string }> = [
  { page: 'theme', label: 'Change theme…' },
  { page: 'textSize', label: 'Change text size…' },
  { page: 'codeFont', label: 'Change code font…' },
  { page: 'codeSize', label: 'Change code size…' },
]

const THEMES: ReadonlyArray<[ThemeChoice, string]> = [
  ['system', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
]
const STOCK_LABEL: Record<StockThemeId, string> = {
  talos: 'Talos',
  paper: 'Paper',
  hearth: 'Hearth',
  iris: 'Iris',
  harbor: 'Harbor',
}
const SIZES: ReadonlyArray<[TextSize, string]> = [
  ['default', 'Default'],
  ['large', 'Large'],
  ['larger', 'Larger'],
  ['largest', 'Largest'],
]

/** Every choice on every page, each marked when it is what is set now. */
export function appearanceChoices(now: AppearanceNow): AppearanceChoice[] {
  const stock = now.stockIds ?? STOCK_THEME_IDS
  return [
    ...THEMES.map(([value, name]) => ({
      id: `look-theme-${value}`,
      label: `Theme: ${name}`,
      page: 'theme' as const,
      set: { what: 'theme', value } as AppearanceSet,
      current: now.theme === value,
    })),
    ...stock.map((value) => ({
      id: `look-stock-${value}`,
      label: `Colour theme: ${STOCK_LABEL[value]}`,
      page: 'theme' as const,
      set: { what: 'stockTheme', value } as AppearanceSet,
      current: now.stockTheme === value,
    })),
    ...SIZES.map(([value, name]) => ({
      id: `look-size-${value}`,
      label: `Text size: ${name}`,
      page: 'textSize' as const,
      set: { what: 'textSize', value } as AppearanceSet,
      current: now.textSize === value,
    })),
    ...CODE_FONTS.map((f) => ({
      id: `look-font-${f.id}`,
      label: `Code font: ${f.label}`,
      page: 'codeFont' as const,
      set: { what: 'codeFont', value: f.id } as AppearanceSet,
      current: now.codeFont === f.id,
    })),
    ...CODE_SIZES.map((value) => ({
      id: `look-codesize-${value}`,
      label: `Code size: ${value}`,
      page: 'codeSize' as const,
      set: { what: 'codeSize', value } as AppearanceSet,
      current: now.codeSize === value,
    })),
  ]
}

export const CURRENT_HINT = PALETTE_TEXT.current
