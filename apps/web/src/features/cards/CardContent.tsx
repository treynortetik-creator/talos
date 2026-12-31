// The same fields, body and files on the live card and when opened again after a decision.
import {
  applyCardEdits,
  bindingFrom,
  type CardT,
  isBodyEditable,
  isPageShareCard,
  PAGE_SHARE_PASSWORD_FIELD,
  payloadHash,
} from '@talos-app/protocol'
import { formatBytes } from '../../lib/format.ts'
import { macSpellCheck } from '../../lib/native/macSpellCheck.ts'
import { IconClip } from '../../ui/icons.tsx'
import { Textarea } from '../../ui/index.ts'
import { CardBody } from './CardBody.tsx'
import { DestinationRows } from './CardDestination.tsx'
import { CardFieldList, type FieldEditor, splitDetailFields } from './CardFieldList.tsx'
import { sentEdits } from './editDrafts.ts'
import { revealHidden } from './util.ts'

export function FinishedCardContent({ card, hash }: { card: CardT; hash: string }) {
  const approved = card.resolution?.action === 'primary' ? card.resolution : undefined
  if (hash !== card.payload_hash || (approved && !approved.edited && hash !== approved.payload_hash))
    return <p>This copy doesn't match the card you were shown. Ask your agent for a new copy.</p>

  // Permission cards have their own preview. Their body can be a raw command.
  if (card.kind === 'permission') return <DestinationRows card={card} />
  let shown = card
  if (approved?.edited) {
    const edits = sentEdits(approved.payload_hash)
    const final = edits && applyCardEdits(bindingFrom(card), edits)
    if (final && payloadHash(final) === approved.payload_hash)
      shown = { ...card, fields: final.fields, body: final.body }
  }
  const original = approved?.edited && shown === card
  if (isPageShareCard(card))
    shown = { ...shown, fields: shown.fields.filter((f) => f.key !== PAGE_SHARE_PASSWORD_FIELD) }
  return (
    <div data-private="">
      {original && <p>This is the draft before your edits. Ask your agent for the final text.</p>}
      <DestinationRows card={shown} />
      <CardContent card={shown} />
    </div>
  )
}

export function CardContent({
  card,
  editor,
  hideBody,
}: {
  card: CardT
  editor?: FieldEditor | undefined
  hideBody?: boolean
}) {
  const body = card.body ?? ''
  const bodyEditable = isBodyEditable(card)
  // The whole text a cut schedule body points to reads after the body it continues (#1763).
  const { head: headFields, detail: detailFields } = splitDetailFields(card)
  return (
    <>
      <CardFieldList card={card} fields={headFields} editor={editor} />

      {!hideBody && (card.body !== undefined || (editor && bodyEditable)) ? (
        <div className="mt-2 border-t border-line pt-2">
          {editor && bodyEditable ? (
            <Textarea
              aria-label="Message body"
              spellCheck={macSpellCheck()}
              rows={8}
              value={editor.draft.body ?? body}
              onChange={(e) => editor.setDraft((d) => ({ ...d, body: e.target.value }))}
            />
          ) : (
            <CardBody text={body} markdown={card.body_format === 'markdown'} />
          )}
        </div>
      ) : null}

      <CardFieldList card={card} stacked fields={detailFields} editor={editor} />

      {card.attachments.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-2" aria-label="Attachments">
          {card.attachments.map((a) => (
            <li
              key={a.media_id}
              className="inline-flex max-w-full items-center gap-1.5 rounded-pill border border-line px-2.5 py-1 text-xs text-text-2"
            >
              <IconClip width={14} height={14} className="shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]" title={revealHidden(a.name)}>
                {revealHidden(a.name)}
              </span>
              <span className="shrink-0 font-mono">{formatBytes(a.size)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  )
}
