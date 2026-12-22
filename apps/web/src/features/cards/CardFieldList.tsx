// The labelled rows of a card (its fields), and the split that puts a schedule card's read-only "whole text" fields after
// its body (#1763).
import type { CardT } from '@talos-app/protocol'
import type { Dispatch, SetStateAction } from 'react'
import { Input, Textarea } from '../../ui/index.ts'
import type { EditDraft } from './logic.ts'
import { revealHidden } from './util.ts'

type Field = CardT['fields'][number]

/** The whole tool lists and diffs a cut schedule body points to (read-only fields keyed tools_full, meta_full, guard_full, prompt_full...). */
const isDetail = (card: CardT, f: Field) =>
  card.kind === 'schedule' &&
  !f.editable &&
  /^(tools_full|meta_full|guard_full|prompt_full|new_prompt)(_\d+)?$/.test(f.key)

export function splitDetailFields(card: CardT): { head: Field[]; detail: Field[] } {
  return {
    head: card.fields.filter((f) => !isDetail(card, f)),
    detail: card.fields.filter((f) => isDetail(card, f)),
  }
}

export function CardFieldList({
  fields,
  editing,
  draft,
  setDraft,
}: {
  fields: Field[]
  editing: boolean
  draft: EditDraft
  setDraft: Dispatch<SetStateAction<EditDraft>>
}) {
  if (fields.length === 0) return null
  return (
    <dl className="mt-2 space-y-1 text-sm">
      {fields.map((f, i) => (
        // by position: an older card may repeat a key, and two rows sharing a React key can swap what they show
        // biome-ignore lint/suspicious/noArrayIndexKey: the field list of a card never reorders
        <div key={`${i}:${f.key}`} className="flex flex-col gap-1 sm:flex-row sm:gap-3">
          <dt className="w-24 shrink-0 pt-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2 [overflow-wrap:anywhere]">
            {revealHidden(f.label)}
          </dt>
          <dd className="min-w-0 flex-1 whitespace-pre-wrap break-words text-text">
            {editing && f.editable ? (
              f.multiline ? (
                <Textarea
                  aria-label={revealHidden(f.label)}
                  value={draft.fields[f.key] ?? f.value}
                  onChange={(e) => setDraft((d) => ({ ...d, fields: { ...d.fields, [f.key]: e.target.value } }))}
                />
              ) : (
                <Input
                  aria-label={revealHidden(f.label)}
                  value={draft.fields[f.key] ?? f.value}
                  onChange={(e) => setDraft((d) => ({ ...d, fields: { ...d.fields, [f.key]: e.target.value } }))}
                />
              )
            ) : (
              <bdi>{revealHidden(f.value)}</bdi>
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}
