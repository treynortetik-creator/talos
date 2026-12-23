// Ported from t3code apps/web/src/components/chat/ThreadFindBar.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// How the find bar looks. ThreadFind.tsx does the finding. Split from it.
import type { KeyboardEvent, MouseEvent, RefObject } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconChevronUp, IconClose } from '../../ui/icons.tsx'

const tool =
  'grid size-11 shrink-0 place-items-center rounded-pill text-text hover:bg-surface-2 aria-disabled:opacity-40'
// the buttons never take the focus off the box: the phone's keyboard stays up while stepping
const keepFocus = (e: MouseEvent) => e.preventDefault()

export function FindBar({
  phone,
  inputRef,
  text,
  onText,
  words,
  loading,
  noBack,
  noNext,
  line,
  onKeyDown,
  onStep,
  onOlder,
  onClose,
}: {
  phone: boolean
  inputRef: RefObject<HTMLInputElement | null>
  text: string
  onText: (text: string) => void
  words: { label: string; note: string; again: string }
  loading: boolean
  noBack: boolean
  noNext: boolean
  /** Nothing was found: the second line says so. */
  line: boolean
  onKeyDown: (e: KeyboardEvent) => void
  onStep: (by: 1 | -1) => void
  onOlder: () => void
  onClose: () => void
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: <search> is not known to every engine the app runs on
    <div
      role="search"
      aria-label="Find in this thread"
      aria-busy={loading}
      data-testid="find-bar"
      onKeyDown={onKeyDown}
      className={cn(
        'text-text',
        phone
          ? 'shrink-0 border-b border-line/60 bg-bg pt-[env(safe-area-inset-top)]'
          : 'absolute top-2 right-3 z-30 w-[min(27rem,calc(100%-1.5rem))] rounded-card border border-line bg-surface shadow-lg',
      )}
    >
      <div className="flex items-center gap-0.5 pl-2">
        <input
          ref={inputRef}
          type="search"
          aria-label="Find in this thread"
          placeholder="Find in this thread"
          value={text}
          onChange={(e) => onText(e.target.value)}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          enterKeyHint="search"
          className="min-h-11 min-w-0 flex-1 appearance-none rounded-button bg-transparent px-2 text-base text-text placeholder:text-text-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&::-webkit-search-cancel-button]:hidden"
        />
        <span
          role="status"
          data-testid="find-count"
          className="shrink-0 px-1 text-xs whitespace-nowrap text-text-2 tabular-nums"
        >
          {words.label}
        </span>
        <button
          type="button"
          aria-label="Previous match"
          title="Previous match"
          aria-disabled={noBack}
          onMouseDown={keepFocus}
          onClick={() => onStep(-1)}
          className={tool}
        >
          <IconChevronUp width={20} height={20} />
        </button>
        <button
          type="button"
          aria-label="Next match"
          title="Next match"
          aria-disabled={noNext}
          onMouseDown={keepFocus}
          onClick={() => onStep(1)}
          className={tool}
        >
          <IconChevronUp width={20} height={20} className="rotate-180" />
        </button>
        <button type="button" aria-label="Close find" title="Close" onClick={onClose} className={tool}>
          <IconClose width={20} height={20} />
        </button>
      </div>
      {line && (
        <div className="flex items-center gap-3 px-4 text-sm text-text-2">
          <span role="status" className="min-w-0 flex-1 py-1">
            {words.note}
          </span>
          {words.again && (
            <button
              type="button"
              onMouseDown={keepFocus}
              onClick={onOlder}
              className="min-h-11 shrink-0 font-semibold text-text underline"
            >
              {words.again}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
