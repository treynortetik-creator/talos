// Ported from t3code apps/web/src/components/chat/ComposerModelEffort.tsx, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Also from ComposerControlsBar.tsx. From the first: a list of models with how long it thinks, and `moveBetweenRows`.
// Changes: the first row of Talos's Session panel, its own words and settings calls (modelChoice.ts); no speed, permission or
// provider controls.
// biome-ignore-all lint/a11y/useSemanticElements: radio rows built from 44px buttons
import { type KeyboardEvent, useId, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconCheck, IconChevron } from '../../ui/icons.tsx'
import { type Choice, type ModelEffort, useModelEffort } from './modelChoice.ts'

/** Up and Down move between the rows of one list; a pick is still Enter, Space or a tap. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
  const index = rows.findIndex((row) => row === document.activeElement)
  const next = rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))]
  if (!next) return
  event.preventDefault()
  next.focus()
  next.scrollIntoView?.({ block: 'nearest' })
}

type ColumnProps = {
  label: string
  rows: Choice[]
  current: string | undefined
  disabled: boolean
  onPick: (value: string) => void
}

function Rows({ labelledBy, ...p }: Omit<ColumnProps, 'label'> & { labelledBy: string }) {
  const id = useId()
  const shown = p.rows.some((r) => r.value === p.current)
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="flex flex-col" onKeyDown={moveBetweenRows}>
      {p.rows.map((r, i) => {
        const on = r.value === p.current
        return (
          <button
            key={r.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={r.label}
            aria-describedby={r.note ? `${id}-${i}` : undefined}
            // one tab stop per list: the current row, else the first
            tabIndex={(shown ? on : i === 0) ? 0 : -1}
            // not `disabled`: that would drop the keyboard focus from the row just picked
            aria-disabled={p.disabled || r.off || undefined}
            onClick={() => {
              if (!p.disabled && !r.off) p.onPick(r.value)
            }}
            className="flex min-h-11 w-full items-center gap-2 rounded-button px-3 py-1 text-left text-sm hover:bg-surface-2 aria-disabled:opacity-50 md:min-h-9"
          >
            <span className="min-w-0 flex-1">
              <span className={cn('block break-words', on && 'font-semibold')}>{r.label}</span>
              {r.note && (
                <span id={`${id}-${i}`} className="block text-xs text-text-2">
                  {r.note}
                </span>
              )}
            </span>
            {on && <IconCheck width={16} height={16} className="shrink-0" />}
          </button>
        )
      })}
    </div>
  )
}

/** One list of choices under its heading; the older ones wait behind one row, open when the current one is among them. */
export function ChoiceColumn({ label, rows, ...p }: ColumnProps) {
  const id = useId()
  const newer = rows.filter((r) => !r.older)
  const older = rows.filter((r) => r.older)
  const [open, setOpen] = useState(older.some((r) => r.value === p.current))
  return (
    <div className="min-w-0">
      <div id={id} className="px-3 pt-1 pb-1 text-xs font-medium text-text-2">
        {label}
      </div>
      <Rows labelledBy={id} rows={newer} {...p} />
      {older.length > 0 && (
        <button
          id={`${id}-older`}
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-button px-3 py-1 text-left text-sm text-text-2 hover:bg-surface-2 md:min-h-9"
        >
          Older models
          <IconChevron width={16} height={16} className={cn('shrink-0', open ? '-rotate-90' : 'rotate-90')} />
        </button>
      )}
      {open && older.length > 0 && <Rows labelledBy={`${id}-older`} rows={older} {...p} />}
    </div>
  )
}

function Choices({ m }: { m: ModelEffort }) {
  const disabled = m.busy || m.blocked !== undefined
  return (
    <div className="flex flex-col gap-2" data-testid="model-effort-choices">
      {m.blocked && (
        <p role="status" className="m-0 rounded-button bg-surface-2 px-3 py-2 text-sm">
          {m.blocked}
        </p>
      )}
      {m.models.length > 0 && (
        <ChoiceColumn
          label={m.heading}
          rows={m.models}
          current={m.currentModel}
          disabled={disabled}
          onPick={(v) => void m.pick('model', v)}
        />
      )}
      {m.efforts.length > 0 && (
        <ChoiceColumn
          label="How long it thinks"
          rows={m.efforts}
          current={m.currentEffort}
          disabled={disabled}
          onPick={(v) => void m.pick('effort', v)}
        />
      )}
      {m.error && (
        <FailureNote said={m.error} className="m-0 break-words px-3 text-sm text-danger" detailsClassName="px-3" />
      )}
      {m.notes.length > 0 && (
        <p data-testid="model-notes" className="m-0 px-3 text-xs text-text-2">
          {m.notes.join(' ')}
        </p>
      )}
    </div>
  )
}

/**
 * The one place for the model of the chat on screen: "Model: Opus", the first row of the Session panel. A tap opens the list,
 * with how long it thinks under it. Where neither can be changed, the row only says which model it is.
 */
export function ModelRow({ threadId }: { threadId: string }) {
  const m = useModelEffort(threadId)
  const [open, setOpen] = useState(false)
  const listId = useId()
  if (!m) return null
  const words = m.model ? `Model: ${m.model}` : 'Model'
  if (m.models.length === 0 && m.efforts.length === 0)
    // nothing to say and nothing to choose: no row
    return !m.model ? null : (
      <p data-testid="session-model" className="m-0 flex min-h-11 items-center break-words px-3 text-sm font-semibold">
        {words}
      </p>
    )
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        data-testid="session-model"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => {
          // a refusal that was on screen goes with the list it was read in
          if (open) m.forget()
          setOpen(!open)
        }}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-button border border-line px-3 text-left text-sm font-semibold hover:bg-surface-2"
      >
        <span className="min-w-0 break-words">{words}</span>
        <IconChevron width={16} height={16} className={cn('shrink-0', open ? '-rotate-90' : 'rotate-90')} />
      </button>
      {open && (
        <div id={listId}>
          <Choices m={m} />
        </div>
      )}
    </div>
  )
}
