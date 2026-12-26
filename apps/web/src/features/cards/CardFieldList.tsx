// The labelled rows of a card (its fields), and the split that puts a schedule card's read-only "whole text" fields after
// its body (#1763).
import type { CardT } from '@talos-app/protocol'
import type { Dispatch, SetStateAction } from 'react'
import { macSpellCheck } from '../../lib/native/macSpellCheck.ts'
import { Input, Textarea } from '../../ui/index.ts'
import { FactRow } from './CardDestination.tsx'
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
  card,
  fields,
  stacked,
  editing,
  draft,
  setDraft,
}: {
  card: CardT
  fields: Field[]
  /** Whole texts, not short facts: under their label on a phone, where a column beside it would be too narrow to read. */
  stacked?: boolean | undefined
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
        <FactRow key={`${i}:${f.key}`} card={card} label={f.label} stacked={stacked}>
          <dd className="min-w-0 flex-1 whitespace-pre-wrap break-words text-text">
            {editing && f.editable ? (
              f.multiline ? (
                <Textarea
                  spellCheck={macSpellCheck()}
                  aria-label={revealHidden(f.label)}
                  value={draft.fields[f.key] ?? f.value}
                  onChange={(e) => setDraft((d) => ({ ...d, fields: { ...d.fields, [f.key]: e.target.value } }))}
                />
              ) : (
                <Input
                  spellCheck={macSpellCheck()}
                  aria-label={revealHidden(f.label)}
                  value={draft.fields[f.key] ?? f.value}
                  onChange={(e) => setDraft((d) => ({ ...d, fields: { ...d.fields, [f.key]: e.target.value } }))}
                />
              )
            ) : (
              <bdi>{revealHidden(f.value)}</bdi>
            )}
          </dd>
        </FactRow>
      ))}
    </dl>
  )
}
