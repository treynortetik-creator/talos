// Ported from t3code apps/web/src/components/chat/ComposerStashMenu.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// What was saved for later: how many, and, opened, one row for each. A row of the + menu; on an iPhone, where + goes to the
// photos, one line above the box. A tap on a row puts it back; the cross asks once more before it deletes.
import { useEffect, useRef, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconChevron, IconClose, IconFile } from '../../ui/icons.tsx'
import type { AsideDraft } from './useAsideDrafts.ts'

const SNIPPET_MAX_CHARS = 90
const DOUBLE_TAP_MS = 500
const snippetGraphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const count = (n: number, one: string) => (n === 0 ? [] : [`${n} ${n === 1 ? one : `${one}s`}`])
/** "2 files", "1 note", "2 files, 1 note"; nothing without either. */
const attached = (d: AsideDraft) =>
  [...count(d.files.length, 'file'), ...count(d.notes?.length ?? 0, 'note')].join(', ')

function snippetOf(d: AsideDraft): string {
  const trimmed = d.text.trim().replace(/\s+/g, ' ')
  if (!trimmed) return attached(d) || (d.quotes[0]?.label ?? 'Empty draft')
  if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed
  const end = snippetGraphemes.segment(trimmed).containing(SNIPPET_MAX_CHARS)?.index ?? SNIPPET_MAX_CHARS
  return `${trimmed.slice(0, end).trimEnd()}…`
}

export function AsideDrafts({
  drafts,
  text,
  onPutBack,
  onDelete,
  menu,
}: {
  drafts: AsideDraft[]
  /** The box's words: typing folds the list, so it does not take the room. */
  text: string
  onPutBack: (id: string) => void
  onDelete: (id: string) => void
  /** A row of the + menu, not the line above the box. */
  menu?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [asking, setAsking] = useState<string | null>(null)
  const askedAt = useRef(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the text is the trigger
  useEffect(() => {
    setOpen(false)
    setAsking(null)
  }, [text])
  if (drafts.length === 0) return null
  return (
    <section aria-label="Saved for later" className={menu ? 'text-sm' : 'kb-hide-banner text-sm'}>
      <button
        type="button"
        data-testid="aside-toggle"
        aria-expanded={open}
        // A press must not pull focus off the box: on a phone the keyboard would drop and move the strip.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpen(!open)
          setAsking(null)
        }}
        className={cn(
          'flex min-h-11 w-full items-center justify-between gap-2 px-3 text-left hover:bg-surface-2',
          menu ? 'rounded-button text-base' : 'text-text-2',
        )}
      >
        {menu ? `Saved for later (${drafts.length})` : `${drafts.length} saved for later`}
        <IconChevron width={16} height={16} className={cn('shrink-0', open ? '-rotate-90' : 'rotate-90')} />
      </button>
      {open && (
        <ul className="m-0 list-none border-t border-line p-0">
          {drafts.map((d) => {
            const snippet = snippetOf(d)
            return (
              <li key={d.id} data-testid="aside-draft" className="flex items-center">
                <button
                  type="button"
                  aria-label={`Put back: ${snippet}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onPutBack(d.id)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 pl-3 text-left hover:bg-surface-2"
                >
                  <span dir="auto" className="min-w-0 flex-1 truncate">
                    {snippet}
                  </span>
                  {attached(d) && d.text.trim() && (
                    <span className="flex shrink-0 items-center gap-1 text-text-2">
                      <IconFile width={14} height={14} /> {attached(d)}
                    </span>
                  )}
                  {asking !== d.id && <span className="shrink-0 px-1 underline">Put back</span>}
                </button>
                {asking === d.id ? (
                  <button
                    type="button"
                    aria-label={`Yes, delete: ${snippet}`}
                    onMouseDown={(e) => e.preventDefault()}
                    // It stands where the cross was: a double tap there must not delete
                    onClick={() => {
                      if (performance.now() - askedAt.current > DOUBLE_TAP_MS) onDelete(d.id)
                    }}
                    className="min-h-11 shrink-0 px-3 font-medium text-danger hover:bg-surface-2"
                  >
                    Delete?
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label={`Delete draft: ${snippet}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      askedAt.current = performance.now()
                      setAsking(d.id)
                    }}
                    className="grid size-11 shrink-0 place-items-center text-text-2 hover:bg-surface-2"
                  >
                    <IconClose width={16} height={16} />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
