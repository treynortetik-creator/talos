// Ported from t3code apps/web/src/components/chat/MarkdownTable.tsx, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Changes: on a touch screen a button only for selected cells (the message's menu copies too, MessageView.tsx); one Copy button with no menu of formats; our button look; it is put above each table after the Markdown is drawn (its HTML comes
// from the sanitizer, which keeps no buttons); no Markdown, CSV, chat-apps or PNG copy.
import { type RefObject, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { announceCopy } from '../../lib/announceCopy.ts'
import { cellClipboard, copyTable } from '../../lib/tableClipboard.ts'
import { useMediaQuery } from '../settings/useMedia.ts'
import { PRESS_MS } from './messageRow.ts'

/** A screen without a mouse to rest on a table: Copy table is in the message's menu only. */
export const TOUCH_QUERY = '(hover: none), (pointer: coarse)'

type Slot = { host: HTMLElement; table: HTMLTableElement; key: number }
let nextKey = 0

type Props = { box: RefObject<HTMLElement | null>; html?: string }

export function TableCopyButtons({ box, html }: Props) {
  const touch = useMediaQuery(TOUCH_QUERY)
  const [slots, setSlots] = useState<Slot[]>([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: html changes when the tables are replaced
  useEffect(() => {
    // A table that was not drawn again keeps its button, so a menu open on it stays open while the reply grows.
    setSlots((had) =>
      Array.from(box.current?.querySelectorAll('table') ?? [], (table) => {
        const kept = had.find((slot) => slot.table === table)
        if (kept) return kept
        const host = document.createElement('div')
        host.className = 'table-copy'
        return { host, table, key: nextKey++ }
      }),
    )
  }, [box, html])
  useEffect(() => {
    for (const { host, table } of slots) {
      if (table.tabIndex < 0) table.tabIndex = 0
      if (table.previousSibling !== host) table.before(host)
    }
  }, [slots])
  return slots.map(({ host, table, key }) =>
    createPortal(<TableCopy table={table} host={host} whole={!touch && html !== undefined} />, host, key),
  )
}

type Cell = HTMLTableCellElement

/** Drag with a mouse, or tap opposite corners. Touch scrolling cancels the tap. */
function useCells(table: HTMLTableElement, host: HTMLElement) {
  const [cells, setCells] = useState<Cell[][]>()
  useEffect(() => {
    let anchor: Cell | undefined
    let selected: Cell[][] = []
    let tap: PointerEvent | undefined
    let timer: number | undefined
    const cancelTap = () => {
      if (!tap) return
      window.clearTimeout(timer)
      tap = undefined
    }
    const clear = () => {
      for (const row of selected) for (const c of row) c.removeAttribute('data-picked')
      selected = []
    }
    const select = (start: Cell, end: Cell) => {
      clear()
      const y = (c: Cell) => (c.parentElement as HTMLTableRowElement).rowIndex
      const left = Math.min(start.cellIndex, end.cellIndex)
      const right = Math.max(start.cellIndex, end.cellIndex)
      for (let i = Math.min(y(start), y(end)); i <= Math.max(y(start), y(end)); i++) {
        const row = Array.from(table.rows[i]?.cells ?? []).slice(left, right + 1)
        for (const c of row) c.setAttribute('data-picked', '')
        selected.push(row)
      }
      document.addEventListener('pointerdown', outside, true)
      setCells(selected)
    }
    // a finger never rests quite still: up to 10 pixels are a tap
    const moved = (a: PointerEvent, b: PointerEvent) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) > 10
    const wander = (e: PointerEvent) => {
      if (tap && moved(tap, e)) cancelTap()
    }
    const stopText = (e: MouseEvent) => e.preventDefault()
    const endDrag = () => {
      table.removeEventListener('pointerover', point)
      document.removeEventListener('mousemove', stopText)
      document.removeEventListener('pointerup', endDrag, true)
      document.removeEventListener('pointercancel', endDrag, true)
    }
    const point = (e: PointerEvent) => {
      const el = e.target as Element
      if (!e.isPrimary) return
      if (e.type === 'pointerdown' && (e.button !== 0 || el.closest('a,button'))) return
      const cell = el.closest<Cell>('td,th')
      if (!cell) return
      if (e.pointerType === 'touch') {
        if (e.type === 'pointerdown') {
          cancelTap()
          tap = e
          timer = window.setTimeout(cancelTap, PRESS_MS)
        } else if (e.type === 'pointerup' && tap) {
          const start = tap
          cancelTap()
          if (e.timeStamp - start.timeStamp >= PRESS_MS) return
          if (start.pointerId !== e.pointerId || moved(start, e)) return
          select(anchor ?? cell, cell)
          anchor = anchor ? undefined : cell
        }
        return
      }
      if (e.type === 'pointerdown') {
        table.addEventListener('pointerover', point)
        document.addEventListener('pointerup', endDrag, true)
        document.addEventListener('pointercancel', endDrag, true)
        if (!e.shiftKey || !anchor) {
          clear()
          setCells(undefined)
          anchor = cell
          document.addEventListener('pointerdown', outside, true)
          return
        }
        e.preventDefault()
      } else if (e.type !== 'pointerover' || e.buttons !== 1 || !anchor || (anchor === cell && !selected.length)) {
        return
      }
      table.focus({ preventScroll: true })
      window.getSelection()?.removeAllRanges()
      document.addEventListener('mousemove', stopText)
      select(anchor, cell)
    }
    const outside = (e: Event) => {
      endDrag()
      if (host.contains(e.target as Node) || table.contains(e.target as Node)) return
      document.removeEventListener('pointerdown', outside, true)
      clear()
      anchor = undefined
      setCells(undefined)
    }
    const copy = (e: ClipboardEvent) => {
      if (!selected.length || !e.clipboardData || window.getSelection()?.toString()) return
      const { plain, html } = cellClipboard(selected)
      e.preventDefault()
      e.clipboardData.setData('text/plain', plain)
      e.clipboardData.setData('text/html', html)
      e.clipboardData.setData('text/tab-separated-values', plain)
      announceCopy(true)
    }
    const events = ['pointerdown', 'pointerup'] as const
    const cancel = ['pointercancel', 'contextmenu'] as const
    table.addEventListener('pointermove', wander)
    for (const type of events) table.addEventListener(type, point)
    for (const type of cancel) table.addEventListener(type, cancelTap)
    table.addEventListener('copy', copy)
    return () => {
      clear()
      cancelTap()
      endDrag()
      for (const type of events) table.removeEventListener(type, point)
      for (const type of cancel) table.removeEventListener(type, cancelTap)
      table.removeEventListener('pointermove', wander)
      document.removeEventListener('pointerdown', outside, true)
      table.removeEventListener('copy', copy)
    }
  }, [table, host])
  return cells
}

function TableCopy({ table, host, whole }: { table: HTMLTableElement; host: HTMLElement; whole: boolean }) {
  const cells = useCells(table, host)
  const [result, setResult] = useState<'Copied' | "Couldn't copy" | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  // the style sheet keeps the button in view while it says how the copy went
  useEffect(() => {
    host.toggleAttribute('data-said', result !== null)
    host.className = cells ? 'copy-cells sticky top-0 left-0 z-10 text-right pointer-fine:h-0' : 'table-copy'
  }, [host, result, cells])
  // Whether the pointer is on the table or on the button's place. Not a `:has(+ table:hover)` rule: the Mac window never showed
  // the button for it.
  useEffect(() => {
    const over = (e: Event) => host.toggleAttribute('data-over', e.type === 'pointerenter')
    const both = [table, host]
    for (const el of both) for (const type of ['pointerenter', 'pointerleave']) el.addEventListener(type, over)
    return () => {
      for (const el of both) for (const type of ['pointerenter', 'pointerleave']) el.removeEventListener(type, over)
    }
  }, [table, host])
  if (!whole && !cells) return null
  const copy = async () => {
    const ok = await copyTable(table, cells)
    announceCopy(ok)
    setResult(ok ? 'Copied' : "Couldn't copy")
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setResult(null), 1500)
  }
  return (
    <button
      type="button"
      aria-label={cells ? 'Copy cells' : 'Copy table'}
      onClick={() => void copy()}
      className="min-h-11 min-w-11 cursor-pointer select-none rounded-[8px] border border-line bg-surface px-2 text-[12px] text-text-2 md:min-h-8"
    >
      {result ?? (cells ? 'Copy cells' : 'Copy')}
    </button>
  )
}
