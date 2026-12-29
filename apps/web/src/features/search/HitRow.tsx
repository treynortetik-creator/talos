// One search hit. Memory reuses it. The snippet is plain text and `marks` are offsets, so the
// highlight is built from text nodes only: nothing in a snippet is ever parsed as HTML.

import { revealHidden } from '../cards/util.ts'
import type { HitRowProps } from '../contracts.ts'
import { Marked } from './Marked.tsx'

export type HitRowFullProps = HitRowProps & {
  marks?: ReadonlyArray<readonly [number, number]>
  /** Where the match is, e.g. "in message". */
  badge?: string
  /** An attached file's name, shown with a paperclip. */
  file?: string
  /** The phone's one list: the message's words first, who and when under them. */
  under?: boolean
  threadTitle?: boolean
}

export function HitRow({ title, snippet, onOpen, marks = [], badge, file, under, threadTitle }: HitRowFullProps) {
  const about = (
    <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs text-text-2">
      <span data-mask={threadTitle} className="min-w-0 max-w-full font-semibold [overflow-wrap:anywhere]">
        {revealHidden(title)}
      </span>
      {(file || badge) && (
        <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">
          {file ? <span aria-hidden="true">📎 </span> : null}
          {file ? <span className="[overflow-wrap:anywhere]">{revealHidden(file)} · </span> : null}
          {badge}
        </span>
      )}
    </span>
  )
  const words = (
    <span className="text-sm text-text [overflow-wrap:anywhere]">
      <Marked text={snippet} marks={marks} />
    </span>
  )
  const body = under ? (
    <>
      {words}
      {about}
    </>
  ) : (
    <>
      {about}
      {words}
    </>
  )
  const cls = 'flex w-full min-w-0 flex-col items-stretch gap-1 border-b border-line/60 px-4 py-3 text-left'
  return onOpen ? (
    <button type="button" onClick={onOpen} className={`${cls} min-h-11 hover:bg-surface`} data-testid="hit-row">
      {body}
    </button>
  ) : (
    <div className={cls} data-testid="hit-row">
      {body}
    </div>
  )
}
