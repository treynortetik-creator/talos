// Appearance: System / Light / Dark, and Text size. "System" removes the override so tokens.css follows prefers-color-scheme.
// Text size sets the root font size (a percentage, so the browser's own default still counts): tokens and Tailwind spacing
// are rem, so the whole app scales with it. Both are device settings, like light/dark: never sent anywhere (audit D53).
// The stock theme further down (an id of STOCK_THEME_IDS, or a custom one) is the exception: it is a setting of the owner's config.
import {
  DEFAULT_THEME,
  STOCK_THEME_IDS,
  STOCK_THEMES,
  type StockThemeId,
  THEME_COLOR_TOKENS,
  THEME_TOKEN_NAMES,
  type Theme,
  type ThemeMode,
  validateTheme,
} from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'

import { applyChatWidth, CHAT_WIDTH_KEY, notifyChatWidth } from './chatWidth.ts'

export type ThemeChoice = 'system' | 'light' | 'dark'
const KEY = 'talos-theme'
const SIZE_KEY = 'talos-text-size'
const subs = new Set<() => void>()

export function getTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'light' || v === 'dark') return v
  } catch {}
  return 'system'
}

export type TextSize = 'default' | 'large' | 'larger' | 'largest'
/** Root font size as a percentage of the browser's default. Default is left unset, exactly as before this control. */
export const TEXT_SIZE_PERCENT: Record<TextSize, number> = { default: 100, large: 115, larger: 130, largest: 150 }

export function getTextSize(): TextSize {
  try {
    const v = localStorage.getItem(SIZE_KEY)
    if (v === 'large' || v === 'larger' || v === 'largest') return v
  } catch {}
  return 'default'
}

// Code typography: its own font and pixel size for source and code fences, apart from the general text size above.
// Only locally installed monospace families are offered (nothing is downloaded). Unset leaves tokens.css's own.
const CODE_FONT_KEY = 'talos-code-font'
const CODE_SIZE_KEY = 'talos-code-size'
export type CodeFont = 'default' | 'system' | 'menlo' | 'courier'
export const CODE_FONTS: Array<{ id: CodeFont; label: string; stack: string }> = [
  { id: 'default', label: 'Talos mono', stack: '' },
  { id: 'system', label: 'System mono', stack: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' },
  { id: 'menlo', label: 'Menlo', stack: 'Menlo, Monaco, monospace' },
  { id: 'courier', label: 'Courier', stack: '"Courier New", Courier, monospace' },
]
export const CODE_SIZES = [11, 12, 13, 14, 16, 18] as const
export const DEFAULT_CODE_SIZE = 12

export function getCodeFont(): CodeFont {
  try {
    const v = localStorage.getItem(CODE_FONT_KEY)
    if (CODE_FONTS.some((f) => f.id === v && v !== 'default')) return v as CodeFont
  } catch {}
  return 'default'
}
export function getCodeSize(): number {
  try {
    const n = Number(localStorage.getItem(CODE_SIZE_KEY))
    if ((CODE_SIZES as readonly number[]).includes(n)) return n
  } catch {}
  return DEFAULT_CODE_SIZE
}
function applyCodeType() {
  const root = document.documentElement
  const stack = CODE_FONTS.find((f) => f.id === getCodeFont())?.stack
  if (stack) root.style.setProperty('--code-font', stack)
  else root.style.removeProperty('--code-font')
  const size = getCodeSize()
  if (size === DEFAULT_CODE_SIZE) root.style.removeProperty('--code-size')
  else root.style.setProperty('--code-size', `${size}px`)
}
export function setCodeFont(font: CodeFont) {
  try {
    if (font === 'default') localStorage.removeItem(CODE_FONT_KEY)
    else localStorage.setItem(CODE_FONT_KEY, font)
  } catch {}
  applyCodeType()
  for (const s of subs) s()
}
export function setCodeSize(size: number) {
  try {
    if (size === DEFAULT_CODE_SIZE) localStorage.removeItem(CODE_SIZE_KEY)
    else localStorage.setItem(CODE_SIZE_KEY, String(size))
  } catch {}
  applyCodeType()
  for (const s of subs) s()
}
export function resetCodeType() {
  setCodeFont('default')
  setCodeSize(DEFAULT_CODE_SIZE)
}
/** Font and size together, as one snapshot string so useSyncExternalStore sees a stable value. */
export function useCodeType(): { font: CodeFont; size: number } {
  const snap = useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => `${getCodeFont()}|${getCodeSize()}`,
    () => `default|${DEFAULT_CODE_SIZE}`,
  )
  const [font, size] = snap.split('|')
  return { font: font as CodeFont, size: Number(size) }
}

export function applyTheme(choice: ThemeChoice = getTheme(), size: TextSize = getTextSize()) {
  const root = document.documentElement
  applyCodeType()
  applyChatWidth()
  if (size === 'default') root.style.removeProperty('font-size')
  else root.style.fontSize = `${TEXT_SIZE_PERCENT[size]}%`
  if (choice === 'system') root.removeAttribute('data-theme')
  else root.dataset.theme = choice
  paintStockTheme(choice)
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim()
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg || '#141110')
}

export function setTheme(choice: ThemeChoice) {
  try {
    if (choice === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, choice)
  } catch {}
  applyTheme(choice, getTextSize())
  for (const s of subs) s()
}

export function setTextSize(size: TextSize) {
  try {
    if (size === 'default') localStorage.removeItem(SIZE_KEY)
    else localStorage.setItem(SIZE_KEY, size)
  } catch {}
  applyTheme(getTheme(), size)
  for (const s of subs) s()
}

/** localStorage keys that hold a device appearance setting (null, from a clear, counts too). */
const APPEARANCE_KEYS = new Set([
  KEY,
  SIZE_KEY,
  'talos-code-font',
  'talos-code-size',
  'talos-stock-theme',
  CHAT_WIDTH_KEY,
])
export const isAppearanceKey = (key: string | null) => key === null || APPEARANCE_KEYS.has(key)

/** Another tab changed an appearance key: paint this tab's root from storage and tell the controls reading it. */
export function repaintFromStorage() {
  applyTheme()
  notifyChatWidth()
  for (const s of subs) s()
}

export function useTextSize(): TextSize {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    getTextSize,
    () => 'default',
  )
}

export function useTheme(): ThemeChoice {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    getTheme,
    () => 'system',
  )
}

/**
 * The CSS custom properties of a theme for one mode, as {name: value}. Only names on the protocol's allowlist appear, and
 * every value is rebuilt from the validated theme (a #rrggbb), never copied. Colours only: fonts and radii are tokens.css's
 * own, whatever an older custom theme still holds. A theme that fails validation gives the default's values, and
 * `problems` says why.
 */
export function themeDeclarations(
  theme: unknown,
  mode: ThemeMode,
): { vars: Record<string, string>; problems: string[] } {
  const checked = validateTheme(theme)
  const t = checked.ok ? checked.theme : DEFAULT_THEME
  const colours = t[mode] as Record<string, string>
  const vars: Record<string, string> = {}
  for (const name of THEME_COLOR_TOKENS) vars[name] = colours[name] as string
  return { vars, problems: checked.ok ? [] : [checked.error] }
}

/** Font and radius tokens an older build set inline on <html>; no theme sets them now, so they are taken off. */
const LEGACY_SHAPE_TOKENS = [
  '--font-display',
  '--font-ui',
  '--font-mono',
  '--radius-card',
  '--radius-bubble',
  '--radius-button',
]

/**
 * Sets a theme's tokens on the root element, for one mode (see `themeDeclarations`). The result says whether the theme
 * applied or was replaced by the default, so the caller can show the reason.
 * Mode changes need another call: the inline values beat the stylesheet's light and dark blocks.
 */
export function applyThemeTokens(
  theme: unknown,
  mode: ThemeMode,
): { applied: 'theme' | 'default'; problems: string[] } {
  const { vars, problems } = themeDeclarations(theme, mode)
  const style = document.documentElement.style
  for (const name of LEGACY_SHAPE_TOKENS) style.removeProperty(name)
  for (const [name, value] of Object.entries(vars)) style.setProperty(name, value)
  return { applied: problems.length === 0 ? 'theme' : 'default', problems }
}

// ---- Applied theme (a stock id | a custom theme) -------------------------------------------------------------
// The theme the owner applied is a setting of the owner's config (`theme`), so every device follows it: a stock id, or a whole
// custom theme the agent drafted and the owner approved on a card. This device keeps a copy so a launch paints the right
// colours before the config has arrived. Light/dark/system above stays per device, and a theme has both modes. Talos is the
// stylesheet itself: choosing it removes the inline tokens. A custom theme is validated every time it is read.
const STOCK_KEY = 'talos-stock-theme'
export type AppliedTheme = StockThemeId | Theme
let memoryStock: AppliedTheme = 'talos'
/** True when this tab's last pick could not be written to storage, so `memoryStock` is the only copy of it. */
let unsaved = false
let parsed: { raw: string; value: AppliedTheme } | null = null

const isStockId = (v: unknown): v is StockThemeId => STOCK_THEME_IDS.some((id) => id === v)

/** Any value from the config or storage: a stock id, a custom theme that passes the validator, or else talos. */
export function stockThemeFromConfig(v: unknown): AppliedTheme {
  if (isStockId(v)) return v
  const r = validateTheme(v)
  return r.ok ? r.theme : 'talos'
}

const stock = (id: StockThemeId) => STOCK_THEMES.find((t) => t.name === id) ?? DEFAULT_THEME

/** A pair uses the existing validated theme format, so older devices also paint both choices.
 * Only identify a built-in palette by its actual colors. An ordinary custom theme keeps its own identity. */
function themeKey(t: AppliedTheme, mode: ThemeMode): StockThemeId | 'custom' {
  if (typeof t === 'string') return t
  if (t.name !== 'paired') return 'custom'
  return (
    STOCK_THEME_IDS.find((id) => {
      const colors = stock(id)[mode]
      return THEME_COLOR_TOKENS.every((k) => colors[k] === t[mode][k])
    }) ?? 'custom'
  )
}

export function withStockTheme(before: AppliedTheme, mode: ThemeMode, id: StockThemeId): AppliedTheme {
  const other = mode === 'light' ? 'dark' : 'light'
  if (themeKey(before, other) === id) return id
  const theme = typeof before === 'string' ? stock(before) : before
  return { ...theme, name: 'paired', [mode]: stock(id)[mode] }
}

const same = (a: AppliedTheme, b: AppliedTheme) => JSON.stringify(a) === JSON.stringify(b)

export function getStockTheme(): AppliedTheme {
  try {
    const raw = localStorage.getItem(STOCK_KEY)
    // Readable storage with no key means talos (another tab chose it); memory speaks only for a pick storage refused.
    if (raw === null) return unsaved ? memoryStock : 'talos'
    if (isStockId(raw)) return raw
    if (parsed?.raw !== raw) parsed = { raw, value: stockThemeFromConfig(JSON.parse(raw)) } // same object while unchanged
    return parsed.value
  } catch {}
  return memoryStock
}

/** Light or dark, as the page is painted now. */
export function currentThemeMode(choice: ThemeChoice = getTheme()): ThemeMode {
  if (choice !== 'system') return choice
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** The theme this tab last painted. Shared storage can be written by another tab, so it cannot say what this document shows. */
let painted: AppliedTheme | undefined

/** Puts the applied theme's tokens on the root for the mode in force, or takes them all off for talos. */
function paintStockTheme(choice: ThemeChoice) {
  const applied = getStockTheme()
  painted = applied
  const mode = currentThemeMode(choice)
  if (themeKey(applied, mode) === 'talos') {
    for (const name of [...THEME_TOKEN_NAMES, ...LEGACY_SHAPE_TOKENS])
      document.documentElement.style.removeProperty(name)
    return
  }
  applyThemeTokens(typeof applied === 'string' ? stock(applied) : applied, mode)
}

/** The owner's pick (or the config's, from another device): applied now and kept for the next launch. */
export function setStockTheme(t: AppliedTheme) {
  memoryStock = t
  try {
    if (t === 'talos') localStorage.removeItem(STOCK_KEY)
    else localStorage.setItem(STOCK_KEY, typeof t === 'string' ? t : JSON.stringify(t))
    unsaved = false
  } catch {
    unsaved = true
  }
  applyTheme()
  for (const s of subs) s()
}

export function useStockTheme(mode?: ThemeMode): StockThemeId | 'custom' {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => themeKey(getStockTheme(), mode ?? currentThemeMode()),
    () => 'talos',
  )
}
/** True when the config's theme is already what this tab has painted (not merely what storage holds). */
export const isStockThemeApplied = (t: AppliedTheme) => painted !== undefined && same(t, painted)

let deviceReset = false

/**
 * The way back from a theme the owner cannot read, reachable without signing in (`?theme=default`).
 * Talos on THIS device for as long as the page lives, or until the owner picks a theme.
 * It writes nothing: no config patch, no stored marker. Whatever the config says is left alone.
 */
function resetStockTheme() {
  deviceReset = true
  setStockTheme('talos')
}
/** True while a reset on this device is in force: the config's theme is not applied here. */
export function stockThemeResetActive(): boolean {
  return deviceReset
}
/** The owner's own pick (Settings): an ordinary choice, and it ends any reset on this device. */
export function pickStockTheme(id: AppliedTheme): boolean {
  const wasReset = deviceReset
  deviceReset = false
  setStockTheme(id)
  return wasReset
}
/** Puts a reset back when the pick that ended it was refused (the value `pickStockTheme` returned). */
export function restoreStockThemeReset(wasReset: boolean) {
  if (wasReset) deviceReset = true
}

/** `?theme=default` in the address: reset, then take the parameter out of the address. Call before the first paint. */
export function resetThemeFromUrl(loc: Location = location, hist: History = history) {
  const q = new URLSearchParams(loc.search)
  if (q.get('theme') !== 'default') return
  resetStockTheme()
  q.delete('theme')
  const rest = q.toString()
  try {
    hist.replaceState(hist.state, '', `${loc.pathname}${rest ? `?${rest}` : ''}${loc.hash}`)
  } catch {}
}
