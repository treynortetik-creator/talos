// Accounts, Permissions, Setup and "My agent now": the Mac app draws them. The page leaves the space empty and says where it is
// (`mac_settings_open`), and `rect: null` whenever something of the page's own would lie under the native part or over it.
import {
  MAC_SETTINGS_ROWS,
  type MAC_SETTINGS_SECTIONS,
  TERMINAL_RECT_MAX,
  type WebToNativeT,
} from '@talos-app/protocol'
import { useLayoutEffect, useRef } from 'react'
import { getShell } from '../../../lib/native/shell.ts'
import { currentThemeMode, getStockTheme, getTextSize } from '../../../lib/theme.ts'
import { onShellReady } from '../../native/shellReady.ts'
import { builtinThemeName } from './themeName.ts'
import { LEFT_OUT_WORDS } from './words.ts'

export type MacSection = (typeof MAC_SETTINGS_SECTIONS)[number]
/** Under this there is not even room for the button the Mac app draws where its part does not fit (`MacSettingsPlace.tiny`). */
const MAC_MIN_SIZE = { width: 160, height: 60 }

const up = (el: Element) => !el.closest('[hidden], [data-state="closed"], [aria-hidden="true"]')
const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const liesOver = (what: string, space: DOMRect) =>
  [...document.querySelectorAll(what)].some((el) => up(el) && overlaps(el.getBoundingClientRect(), space))

/** A sheet or dialog takes the whole window. A menu or a popup can say it is a dialog too, but it is a box of its own. */
const SHEETS = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]'
const MENUS = '[data-radix-popper-content-wrapper], [role="menu"]'
const TOASTS = '[data-swipe-direction][data-state="open"]'
const sheetOpen = () => [...document.querySelectorAll(SHEETS)].some((el) => up(el) && !el.closest(MENUS))
/** The longest a Tab key takes to move the focus. */
const TAB_MOVES_MS = 500
const TOO_SMALL = 'Make the window bigger to see these settings.'
const UNDER_MENU = 'Close the menu to see these settings.'

const whole = (n: number) => Math.min(TERMINAL_RECT_MAX, Math.max(0, Math.round(n)))
type Open = Extract<WebToNativeT, { type: 'mac_settings_open'; sheet?: undefined }>

/** `row` is the search result that led here, and `visit` tells one arrival from the next. Without a `height` it takes the room there is. */
export function NativeSpace({
  section,
  row,
  visit,
  height,
}: {
  section: MacSection
  row?: string | undefined
  visit: string
  height?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  const want = useRef(section)
  want.current = section
  const rowToShow = useRef<string | undefined>(undefined)
  const soonRef = useRef(() => {})
  /** Tab came onto this place: the keyboard goes on into the Mac's part. */
  const enter = useRef(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let said: Open | null = null
    let frame = 0
    const post = (m: Open) => getShell()?.bridge.send(m)
    const report = () => {
      frame = 0
      const r = el.getBoundingClientRect()
      // a whole number, as sent: a box of a fixed height can measure a hair under it
      // scrolled out in part (a tiny window): the Mac's part would lie over what stands below
      const page = el.closest('[data-mac-page]')?.getBoundingClientRect() ?? r
      const inSight = whole(r.top) >= whole(page.top) && whole(r.bottom) <= whole(page.bottom)
      const big = inSight && whole(r.width) >= MAC_MIN_SIZE.width && whole(r.height) >= MAC_MIN_SIZE.height
      // written here, not through React, so the words are gone before a rectangle is sent
      const underMenu = big && liesOver(MENUS, r)
      const words = big ? (underMenu ? UNDER_MENU : '') : TOO_SMALL
      if (el.textContent !== words) el.textContent = words
      for (const box of document.querySelectorAll(`${TOASTS}, ${MENUS}`)) sizes?.observe(box)
      const fits = big && !underMenu && !sheetOpen() && !liesOver(TOASTS, r)
      const mode = currentThemeMode()
      const next: Open = {
        type: 'mac_settings_open',
        section: want.current,
        rect: fits ? { x: whole(r.left), y: whole(r.top), width: whole(r.width), height: whole(r.height) } : null,
        theme: { mode, name: builtinThemeName(getStockTheme(), mode) },
        text_size: getTextSize(),
      }
      // one stop for Tab while the Mac's part lies here (MacSettingsTab.swift); set only on a change, as the tree is watched
      const stop = fits ? 0 : -1
      if (el.tabIndex !== stop || !el.hasAttribute('tabindex')) el.tabIndex = stop
      const show = fits ? rowToShow.current : undefined
      const goIn = fits && enter.current && document.activeElement === el
      enter.current = false
      if (!show && !goIn && JSON.stringify(next) === JSON.stringify(said)) return
      said = next
      if (show) rowToShow.current = undefined
      post({ ...next, ...(show ? { row: show } : {}), ...(goIn ? { enter: true as const } : {}) })
    }
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(report)
    }
    soonRef.current = soon
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(soon) : null
    sizes?.observe(el)
    sizes?.observe(document.body)
    // Sheets and popups mount on the body; a sidebar that folds, a theme and a text size are changes to the tree or its root.
    const tree = new MutationObserver(soon)
    tree.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)')
    scheme?.addEventListener('change', soon)
    window.addEventListener('resize', soon)
    window.addEventListener('scroll', soon, true)
    document.addEventListener('transitionend', soon, true)
    document.addEventListener('animationend', soon, true)
    // Only Tab leads in: this place also gets the focus back when the window comes forward, or when Tab leaves the part.
    // WebKit moves the focus a moment after the key, so the key is remembered for that long, and for one focus.
    let tabAt = Number.NEGATIVE_INFINITY
    const onKey = (e: KeyboardEvent) => {
      tabAt = e.key === 'Tab' ? performance.now() : Number.NEGATIVE_INFINITY
    }
    const onFocus = () => {
      if (performance.now() - tabAt > TAB_MOVES_MS) return
      tabAt = Number.NEGATIVE_INFINITY
      enter.current = true
      soon()
    }
    window.addEventListener('keydown', onKey, true)
    el.addEventListener('focus', onFocus)
    const offReady = onShellReady(() => {
      said = null // the app forgets what a page told it before its `ready`
      soon()
    })
    soon()
    return () => {
      cancelAnimationFrame(frame)
      sizes?.disconnect()
      tree.disconnect()
      scheme?.removeEventListener('change', soon)
      window.removeEventListener('resize', soon)
      window.removeEventListener('scroll', soon, true)
      document.removeEventListener('transitionend', soon, true)
      document.removeEventListener('animationend', soon, true)
      window.removeEventListener('keydown', onKey, true)
      el.removeEventListener('focus', onFocus)
      offReady()
      soonRef.current = () => {}
      if (said?.rect) post({ ...said, rect: null })
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new arrival names the row again, a new section is told
  useLayoutEffect(() => {
    // the message is refused whole with a row of another tab, so only a native row of this one goes
    rowToShow.current = MAC_SETTINGS_ROWS.some((r) => r.id === row && r.draw === 'native' && r.tab === section)
      ? row
      : undefined
    soonRef.current()
  }, [section, row, visit])

  const fixed = height !== undefined
  return (
    <div
      ref={ref}
      data-mac-native=""
      data-left-out={LEFT_OUT_WORDS}
      className={`${fixed ? 'w-full shrink-0' : 'min-h-[128px] flex-1'} px-4 text-center text-sm text-text-2 outline-none`}
      style={fixed ? { height } : undefined}
    />
  )
}
