import type { KeyboardEvent } from 'react'

type MenuMove = 'first' | 'last' | -1 | 1
const MENU_MOVES = new Map<string, MenuMove>([
  ['Home', 'first'],
  ['End', 'last'],
  ['ArrowUp', -1],
  ['ArrowDown', 1],
])

export function focusMenuItem(menu: HTMLElement | null, move: MenuMove): void {
  if (!menu) return
  const items = [
    ...menu.querySelectorAll<HTMLElement>(
      ':is([role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]):not(:disabled)',
    ),
  ]
  if (!items.length) return

  if (move === 'first') {
    items[0]?.focus()
    return
  }
  if (move === 'last') {
    items.at(-1)?.focus()
    return
  }

  const current = items.indexOf(menu.ownerDocument.activeElement as HTMLElement)
  const anchor = current === -1 && move === -1 ? 0 : current
  items[(anchor + move + items.length) % items.length]?.focus()
}

export function menuNavigation(e: KeyboardEvent<HTMLElement>, close?: () => void): void {
  // Radix loops Tab inside a popover. Leave a menu through its trigger instead.
  if (e.key === 'Tab' && close) {
    e.preventDefault()
    close()
    return
  }
  const move = MENU_MOVES.get(e.key)
  if (move === undefined) return
  e.preventDefault()
  focusMenuItem(e.currentTarget, move)
}
