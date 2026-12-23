// Ported from t3code apps/web/src/questionAttachments.ts, commit 8d3a6afe41bdfa274cd7a3bd93cf470871b3fdb2, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The owner's own answer to a question card: words, photos and files, or both. As in T3 Code, each question keeps its files apart from the
// message box while it waits, nothing goes until every upload is done, and files that did not go with the answer move to the message box.
// The files are the composer's own chips (upload, progress, retry, sign-out wipe), kept under a key of the card's.
import {
  type AttachmentRefT,
  type CardT,
  cleanDialogText,
  DIALOG_TEXT_MAX,
  MAX_MESSAGE_ATTACHMENTS,
  ownValue,
  questionSentText,
} from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { expiryGuessed } from '../../lib/cardCache.ts'
import { NoAnswerError, type TalosClient, TalosClientError, useTalosClient } from '../../lib/client.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { Button } from '../../ui/button.tsx'
import { IconImage } from '../../ui/icons.tsx'
import { ChipList } from '../composer/ComposerChips.tsx'
import { type Chip, EMPTY_CHIPS, removeChip, uploadChip, useComposerStore } from '../composer/composerStore.ts'

/** Where a card's files wait. A thread id never holds a colon, so this is no thread's message box. */
const keyOf = (cardId: string) => `question:${cardId}`
const chipsOf = (key: string): Chip[] => ownValue(useComposerStore.getState().chips, key) ?? EMPTY_CHIPS

const NOT_SENT = 'That question closed before your agent got the photo or file you added. It is in the message box.'
const WENT_WITHOUT = 'Your answer went without the photo or file you added. It is in the message box.'
const NOT_ALL_WENT = 'Not every photo or file you added went with that answer. What you added is in the message box.'

const triesOf = (cardId: string) => ownValue(useComposerStore.getState().answerTries, cardId) ?? NO_TRIES
const NO_TRIES: readonly (readonly string[])[] = []
const setTries = (cardId: string, tries: readonly (readonly string[])[]) =>
  useComposerStore.setState((s) => {
    const { [cardId]: _was, ...rest } = s.answerTries
    return { answerTries: tries.length > 0 ? { ...rest, [cardId]: tries } : rest }
  })

/** What is left of a card's files moves to its thread's message box, which says so in `words`. */
function setAside(client: TalosClient, card: CardT, words: string): void {
  const chips = chipsOf(keyOf(card.id))
  if (chips.length === 0) return
  for (const c of chips) removeChip(keyOf(card.id), c.key)
  const { setChips, setNotice } = useComposerStore.getState()
  for (const c of chips) {
    if (c.state === 'ready') setChips(card.thread_id, (cur) => [...cur, c])
    else if (c.file) void uploadChip(client, card.thread_id, c.file) // still on its way: it starts again there
  }
  setNotice(card.thread_id, words)
}

/**
 * Sends an answer with these files (none: a plain choice). The files stay kept: the relay's yes is not the Mac's, and a yes that was lost is not
 * a no, so how the card ends decides (`settleFiles`). Only a refusal says for certain that this try went nowhere.
 */
export async function sendWithFiles(
  client: TalosClient,
  card: CardT,
  files: readonly AttachmentRefT[],
  send: () => Promise<void>,
): Promise<void> {
  const tried = files.map((f) => f.media_id)
  setTries(card.id, [...triesOf(card.id), tried])
  try {
    await send()
  } catch (e) {
    if (e instanceof TalosClientError && !(e instanceof NoAnswerError))
      setTries(
        card.id,
        triesOf(card.id).filter((t) => t !== tried),
      )
    throw e
  }
  // a choice went, and whatever becomes of it, it holds none of the files
  if (files.length === 0) setAside(client, card, WENT_WITHOUT)
}

/** The card as it stands now: files that reached the agent are dropped, and once the question is over the others move to the message box. */
function settleFiles(client: TalosClient, card: CardT): void {
  const tries = triesOf(card.id)
  if (card.state === 'pending') return
  // an answer from here is with the Mac, which has not said yet
  if (tries.length > 0 && (card.state === 'resolved' || expiryGuessed(card))) return
  const answered = card.state === 'done' && card.result?.ok === true
  // the card counts the files the agent got: fewer than went means some did not arrive, or that another device's answer was taken
  const went = answered
    ? tries.find((t) => t.length > 0 && card.result?.text === questionSentText(t.length))
    : undefined
  for (const c of chipsOf(keyOf(card.id)))
    if (c.ref && went?.includes(c.ref.media_id)) removeChip(keyOf(card.id), c.key)
  const words =
    !answered || tries.length === 0
      ? NOT_SENT
      : went || tries.every((t) => t.length === 0)
        ? WENT_WITHOUT
        : NOT_ALL_WENT
  setAside(client, card, words)
  if (tries.length > 0) setTries(card.id, [])
}

/** Settles a card's files as the card changes, or when it is on screen again after it ended. */
export function useQuestionFiles(client: TalosClient, card: CardT): void {
  const tries = useComposerStore((s) => ownValue(s.answerTries, card.id))
  // biome-ignore lint/correctness/useExhaustiveDependencies: a refused try can be what a card that is over was waiting for
  useEffect(() => settleFiles(client, card), [client, card, tries])
}

const leftOutWords = (n: number) =>
  `Only ${MAX_MESSAGE_ATTACHMENTS} files fit in one answer. ${n} ${n === 1 ? 'was' : 'were'} not added.`

/** The free-text option of a question: the owner's own words and, where `takesFiles`, photos and files, sent in one signed answer. */
export function OwnAnswer({
  cardId,
  label,
  titleId,
  text,
  onText,
  busy,
  takesFiles,
  onSend,
}: {
  cardId: string
  label: string
  titleId: string
  text: string
  onText: (text: string) => void
  busy: boolean
  takesFiles: boolean
  onSend: (text: string | undefined, files: AttachmentRefT[]) => void
}) {
  const client = useTalosClient()
  const key = keyOf(cardId)
  const chips = useComposerStore((s) => ownValue(s.chips, key)) ?? EMPTY_CHIPS
  const chipsRef = useRef<HTMLUListElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [leftOut, setLeftOut] = useState(0)

  const words = cleanDialogText(text)
  const wrong = text !== '' && words === null
  const files = chips.flatMap((c) => (c.state === 'ready' && c.ref ? [c.ref] : []))
  const waiting = chips.some((c) => c.state === 'uploading')
  const failed = chips.some((c) => c.state === 'error')
  const ready = !waiting && !failed && (words !== null || (text.trim() === '' && files.length > 0))

  const add = (list: readonly File[]) => {
    const room = Math.max(0, MAX_MESSAGE_ATTACHMENTS - chipsOf(key).length)
    setLeftOut(Math.max(0, list.length - room))
    for (const f of list.slice(0, room)) void uploadChip(client, key, f)
  }

  // the button sends on its own click: the Mac app's guard (ProtectedInputScript.swift) cancels the submit that would follow
  const send = () => {
    if (ready && !busy) onSend(words ?? undefined, files)
  }

  return (
    <form
      data-testid="dialog-free-text"
      className="flex w-full min-w-0 flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      <label htmlFor={`${titleId}-text`} className="text-sm text-text-2">
        {label}
      </label>
      <input
        id={`${titleId}-text`}
        type="text"
        value={text}
        maxLength={DIALOG_TEXT_MAX}
        autoComplete="off"
        disabled={busy}
        aria-invalid={wrong}
        aria-describedby={wrong ? `${titleId}-text-hint` : undefined}
        className="min-h-11 min-w-0 rounded-button border border-line bg-surface-2 px-3 py-2 text-base text-text"
        onChange={(e) => onText(e.target.value)}
        onPaste={(e) => {
          const pictures = takesFiles
            ? Array.from(e.clipboardData.files ?? []).filter((f) => f.type.startsWith('image/'))
            : []
          if (pictures.length === 0) return
          e.preventDefault()
          add(pictures)
        }}
      />
      {wrong ? (
        <p id={`${titleId}-text-hint`} className="text-xs text-text-2">
          Use plain text on one line.
        </p>
      ) : null}
      {takesFiles ? (
        <>
          {/* outside the card: the Mac app's guard (ProtectedInputScript.swift) cancels a scripted click inside one */}
          {createPortal(
            <input
              ref={input}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              data-testid="question-files-input"
              onChange={(e) => {
                add(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />,
            document.body,
          )}
          {chips.length > 0 ? (
            <ChipList
              chips={chips}
              chipsRef={chipsRef}
              client={client}
              threadId={key}
              keepAndClear={async () => {}}
              removeFileChip={(c) => {
                removeChip(key, c.key)
                setLeftOut(0)
              }}
            />
          ) : null}
          {leftOut > 0 || waiting || failed ? (
            <p role="status" className="text-xs text-text-2">
              {leftOut > 0
                ? leftOutWords(leftOut)
                : failed
                  ? 'Retry the file that did not upload, or remove it.'
                  : 'You can send your answer once the upload is done.'}
            </p>
          ) : null}
          <Button type="button" variant="ghost" disabled={busy} onClick={() => input.current?.click()}>
            <IconImage /> Add a photo or file
          </Button>
        </>
      ) : null}
      <AnswerButton
        type="submit"
        variant="outline"
        disabled={busy || !ready}
        onClick={(e) => {
          e.preventDefault()
          send()
        }}
      >
        Send your answer
      </AnswerButton>
    </form>
  )
}
