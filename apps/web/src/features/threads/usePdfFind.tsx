import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isMacPlatform } from '../../lib/keymap.ts'
import { IconArrowDown, IconClose, IconSearch } from '../../ui/icons.tsx'
import { ESCAPE_BOX, isImeKey, searchBoxKeys } from '../../ui/keys.ts'
import { findPdf, type PageHits } from './pdfFind.ts'

export const iconControl =
  'grid size-11 shrink-0 place-items-center rounded-pill text-text hover:bg-surface-2 disabled:opacity-50'

const empty = { query: '', pages: [] as PageHits[], total: 0, note: '' }

export function usePdfFind(pdf: PDFDocumentProxy | undefined, setPage: (page: number) => void) {
  const input = useRef<HTMLInputElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [value, setValue] = useState<string | null>(null)
  const query = value?.trim() ?? ''
  const [found, setResult] = useState(empty)
  const result = query === found.query ? found : empty
  const [index, setIndex] = useState(0)
  const selected = result.pages.find((p) => index < p.first + p.count)
  const open = value !== null
  const close = () => {
    setValue(null)
    button.current?.focus()
  }

  useEffect(() => {
    if (!pdf) {
      setValue(null)
      return
    }
    const shortcut = (e: KeyboardEvent) => {
      if (!e.metaKey && !(e.ctrlKey && !isMacPlatform())) return
      if (e.altKey || e.shiftKey || isImeKey(e) || (e.code !== 'KeyF' && e.key.toLowerCase() !== 'f')) return
      e.preventDefault()
      e.stopPropagation()
      setValue((v) => v ?? '')
      input.current?.focus({ preventScroll: true })
      input.current?.select()
    }
    window.addEventListener('keydown', shortcut, true)
    return () => window.removeEventListener('keydown', shortcut, true)
  }, [pdf])

  useLayoutEffect(() => {
    if (open) input.current?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    setIndex(0)
    setResult(empty)
    if (!pdf || !query) return
    const ac = new AbortController()
    const delay = setTimeout(async () => {
      const pages: PageHits[] = []
      let total = 0
      let updated = 0
      const note = await findPdf(pdf, query, ac.signal, (hits) => {
        pages.push(hits)
        total += hits.count
        if (!hits.first) setPage(hits.page)
        if (!hits.first || performance.now() - updated > 150) {
          updated = performance.now()
          setResult({ query, pages: [...pages], total, note: 'Searching…' })
        }
      })
      if (!ac.signal.aborted) setResult({ query, pages, total, note: note ?? '' })
    }, 180)
    return () => {
      clearTimeout(delay)
      ac.abort()
    }
  }, [pdf, query, setPage])

  const move = (by: number) => {
    const { total, pages } = result
    if (!total) return
    const next = (index + by + total) % total
    const page = pages.find((p) => next < p.first + p.count)
    if (page) setPage(page.page)
    setIndex(next)
  }
  return {
    query: selected ? query : '',
    page: selected?.page,
    active: selected ? index - selected.first : -1,
    toggle: (
      <button
        type="button"
        ref={button}
        title="Find in PDF"
        aria-label="Find in PDF"
        aria-expanded={open}
        className={iconControl}
        onClick={() => (open ? close() : setValue(''))}
      >
        <IconSearch />
      </button>
    ),
    bar: open && (
      <div className="shrink-0 border-b border-line px-2">
        <div className="mx-auto flex max-w-lg items-center">
          <input
            {...ESCAPE_BOX}
            data-no-capture=""
            ref={input}
            type="search"
            aria-label="Find in PDF"
            placeholder="Find in PDF"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={512}
            className="min-w-0 flex-1 rounded-button border border-line bg-bg px-2 py-1 text-base text-text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) =>
              searchBoxKeys({
                value,
                onClear: () => setValue(''),
                onClose: close,
                onEnter: () => move(e.shiftKey ? -1 : 1),
              })(e)
            }
          />
          <span role="status" className="px-1 text-xs tabular-nums">
            {query && (result.total ? `${index + 1} of ${result.total}` : !result.note && 'Searching…')}
          </span>
          <button
            type="button"
            className={iconControl}
            disabled={!result.total}
            aria-label="Previous match"
            onClick={() => move(-1)}
          >
            <IconArrowDown className="rotate-180" />
          </button>
          <button
            type="button"
            className={iconControl}
            disabled={!result.total}
            aria-label="Next match"
            onClick={() => move(1)}
          >
            <IconArrowDown />
          </button>
          <button type="button" className={iconControl} aria-label="Close search" onClick={close}>
            <IconClose />
          </button>
        </div>
        {query && result.note && (
          <p role="status" className="m-0 pb-1 text-center text-sm text-text-2">
            {result.note}
          </p>
        )}
      </div>
    ),
  }
}
