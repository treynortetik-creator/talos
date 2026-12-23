// Ported from t3code apps/web/src/components/chat/MarkdownTable.tsx, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Changes: on a touch screen no button (the message's menu copies too, MessageView.tsx); one Copy button with no menu of formats; our button look; it is put above each table after the Markdown is drawn (its HTML comes
// from the sanitizer, which keeps no buttons); no Markdown, CSV, chat-apps or PNG copy.
import { type RefObject, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { announceCopy } from '../../lib/announceCopy.ts'
import { copyTable } from '../../lib/tableClipboard.ts'
import { useMediaQuery } from '../settings/useMedia.ts'

/** A screen without a mouse to rest on a table: Copy table is in the message's menu only. */
export const TOUCH_QUERY = '(hover: none), (pointer: coarse)'

type Slot = { host: HTMLElement; table: HTMLTableElement; key: number }
let nextKey = 0

type Props = { box: RefObject<HTMLElement | null>; html: string }

export function TableCopyButtons(p: Props) {
  return useMediaQuery(TOUCH_QUERY) ? null : <Buttons {...p} />
}

function Buttons({ box, html }: Props) {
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
    for (const { host, table } of slots) if (table.previousSibling !== host) table.before(host)
  }, [slots])
  return slots.map(({ host, table, key }) => createPortal(<TableCopy table={table} host={host} />, host, key))
}

function TableCopy({ table, host }: { table: HTMLTableElement; host: HTMLElement }) {
  const [result, setResult] = useState<'Copied' | "Couldn't copy" | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  // the style sheet keeps the button in view while it says how the copy went
  useEffect(() => {
    host.toggleAttribute('data-said', result !== null)
  }, [host, result])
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
  const copy = async () => {
    const ok = await copyTable(table)
    announceCopy(ok)
    setResult(ok ? 'Copied' : "Couldn't copy")
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setResult(null), 1500)
  }
  return (
    <button
      type="button"
      aria-label="Copy table"
      onClick={() => void copy()}
      className="min-h-11 min-w-11 cursor-pointer select-none rounded-[8px] border border-line bg-surface px-2 text-[12px] text-text-2 md:min-h-8"
    >
      {result ?? 'Copy'}
    </button>
  )
}
