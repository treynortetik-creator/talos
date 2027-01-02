// Composer (8.3): + attach, text field and Send. This file lays the pieces out; the state and effects live in the hooks beside it.
import { findPastedKey, ownValue } from '@talos-app/protocol'
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { startTyping } from '../../lib/keyboardViewport.ts'
import { useStorage } from '../../lib/storageContext.tsx'
import { useCompactNote } from '../session/panelSession.ts'
import { SlashPicker, useSlashPicker } from '../session/SlashPicker.tsx'
import { useSessionController } from '../session/store.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useSaveKey } from '../thread-sessions/store.ts'
import { useWarmThread } from '../thread-sessions/useWarmThread.ts'
import { WaitingMessages } from '../threads/WaitingMessages.tsx'
import { AsideDrafts } from './AsideDrafts.tsx'
import { ChipList, useChipUpkeep } from './ComposerChips.tsx'
import {
  ErrorLine,
  HeldSendBar,
  NoteLine,
  PastedFileBar,
  PickingBar,
  ReplyBar,
  TooLongBar,
} from './ComposerNotices.tsx'
import { QuoteList } from './ComposerQuotes.tsx'
import { ComposerToolbar } from './ComposerToolbar.tsx'
import {
  type Chip,
  EMPTY_ASIDES,
  EMPTY_CHIPS,
  EMPTY_PICKS,
  EMPTY_QUOTES,
  takesSlot,
  useComposerStore,
} from './composerStore.ts'
import { FolderCard } from './FolderCard.tsx'
import { PastedKeyLine } from './PastedKeyLine.tsx'
import { ThreadMentionPicker, useThreadMentionPicker } from './ThreadMentionPicker.tsx'
import type { ThreadStarter } from './threadStarter.ts'
import { useAsideDrafts } from './useAsideDrafts.ts'
import { useChipRefs } from './useChipRefs.ts'
import { useComposerAttachments } from './useComposerAttachments.ts'
import { useComposerDraft } from './useComposerDraft.ts'
import { useComposerKeyboard } from './useComposerKeyboard.ts'
import { hasWords, type Note, PICK_WAIT, useComposerSend } from './useComposerSend.ts'
import { useComposerStop } from './useComposerStop.ts'
import { useComposerTextBox } from './useComposerTextBox.ts'
import { useHeldSend } from './useHeldSend.ts'
import { useNextMessage } from './useNextMessage.ts'
import { type ComposerPaste, usePageInput } from './usePageInput.ts'
import { useReplyQuote } from './useReplyQuote.ts'
import { useWaitingEdit } from './useWaitingEdit.ts'

export function Composer({
  threadId,
  placeholder,
  replyFocus,
  starter,
}: {
  threadId: string
  placeholder?: string
  replyFocus?: string | undefined
  /** The box of a thread that is not made yet: its first message makes it. The cursor starts in the box. */
  starter?: ThreadStarter
}) {
  const client = useTalosClient()
  // On a phone + , the text and Send share one line (app.css, .composer-root[data-inline])
  const inline = useMediaQuery(PHONE_QUERY)
  const storage = useStorage()
  const [text, setText] = useState('')
  // Chips live in the store, per thread: switching threads and coming back keeps them, and an upload goes on meanwhile.
  const chips = useComposerStore((s) => ownValue(s.chips, threadId)) ?? EMPTY_CHIPS
  const files = chips.filter(takesSlot)
  const pastedFile = chips.findLast((c) => c.paste)
  const storeSetChips = useComposerStore((s) => s.setChips)
  const setChips = useCallback(
    (next: Chip[] | ((cur: Chip[]) => Chip[])) => storeSetChips(threadId, next),
    [storeSetChips, threadId],
  )
  const picks = useComposerStore((s) => ownValue(s.picks, threadId)) ?? EMPTY_PICKS
  const picking = picks[0]?.what
  const quotes = useComposerStore((s) => ownValue(s.quotes, threadId)) ?? EMPTY_QUOTES
  const asides = useComposerStore((s) => ownValue(s.asides, threadId)) ?? EMPTY_ASIDES
  const removeQuote = useComposerStore((s) => s.removeQuote)
  const setLastBox = useComposerStore((s) => s.setLastBox)
  useEffect(() => setLastBox(threadId), [setLastBox, threadId])
  const replyTarget = useComposerStore((s) => ownValue(s.replyTo, threadId))
  const setReplyTo = useComposerStore((s) => s.setReplyTo)
  const [error, setError] = useState<string | null>(null)
  // CC-C3: the `/` picker and a calm note for session controls run from the box.
  const [note, setNote] = useState<Note | null>(null)
  const session = useSessionController()
  const picker = useSlashPicker(starter ? '' : text, threadId) // a command needs a thread to run in
  const warm = useWarmThread(threadId)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const chipsRef = useRef<HTMLUListElement>(null)
  const leftNote = useRef(false) // the "not sent" note below is showing
  const holdsKey = useRef(false) // a pasted key waits above the box

  const loaded = useComposerDraft({ storage, threadId, text, setText, setError, taRef })
  const filesLoaded = useChipRefs({ storage, threadId, chips })
  useReplyQuote({ storage, threadId, target: replyTarget })
  const { syncFromDom, keepFocus, emptyBox } = useComposerTextBox({ taRef, text, setText })
  const { send, carries, noteNotUploaded, uploading, tooLong, canSend, canHold } = useComposerSend({
    client,
    starter,
    storage,
    threadId,
    loaded,
    filesLoaded,
    text,
    taRef,
    chips,
    picks,
    quotes,
    setChips,
    replyTarget,
    setReplyTo,
    session,
    setText,
    setError,
    setNote,
    leftNote,
    holdsKey,
    keepFocus,
    emptyBox,
  })
  const aside = useAsideDrafts({
    storage,
    threadId,
    taRef,
    setText,
    setError,
    setNote,
    leftNote,
    emptyBox,
    keepFocus,
  })
  const waitingEdit = useWaitingEdit({
    storage,
    threadId,
    loaded,
    taRef,
    text,
    setText,
    hasBox: hasWords(text) || chips.length > 0 || quotes.length > 0,
    stashBox: aside.stashBox,
    putBack: aside.putBack,
    emptyBox,
    keepForLater: aside.keep,
    send,
  })
  // While a waiting message is edited the box holds its words: saving them for later would let them be sent twice
  const editingWaiting = waitingEdit.editing !== undefined
  const canSetAside = !editingWaiting && (hasWords(text) || chips.length > 0 || quotes.length > 0)
  const stop = useComposerStop(threadId)
  const mentions = useThreadMentionPicker({ threadId, text, setText, taRef })
  const { choose, submit, onKeyDown } = useComposerKeyboard({
    picker,
    mentions,
    storage,
    threadId,
    taRef,
    setText,
    setNote,
    setError,
    send: waitingEdit.submit,
    saveForLater: () => {
      if (!editingWaiting) void aside.setAside()
    },
    cancelEdit: editingWaiting ? waitingEdit.cancel : undefined,
    carries,
    noteNotUploaded,
    stop,
  })
  const heldFor = useHeldSend({
    threadId,
    text,
    chips,
    picks,
    quotes,
    replyTarget,
    taRef,
    submit,
    canSend,
    setError,
    noteNotUploaded,
  })
  // A paste with a well-known key in it waits above the box instead of going in; leaving the chat drops it
  const [heldKey, setHeldKey] = useState<{ threadId: string; text: string; n: number } | null>(null)
  holdsKey.current = heldKey?.threadId === threadId
  const canSaveKey = useSaveKey()
  const holdKey = (pasted: string) => {
    if (!findPastedKey(pasted)) return false
    setHeldKey((h) => ({ threadId, text: pasted, n: (h?.n ?? 0) + 1 }))
    return true
  }
  useEffect(() => setHeldKey((h) => (h?.threadId === threadId ? h : null)), [threadId])
  const att = useComposerAttachments({ client, storage, threadId, text, quotes, taRef, setText, setError, holdKey })
  const onPaste = (e: ComposerPaste) => {
    // pasted words replace what the note was about: it goes, as it does for typing
    try {
      if (e.clipboardData.getData('text/plain') !== '') setNote(null)
    } catch {
      // an unreadable clipboard: leave the note
    }
    att.onPaste(e)
  }
  usePageInput(!starter, taRef, onPaste)
  const restorablePaste = pastedFile && att.canRestore(pastedFile) ? pastedFile : undefined

  // A line sent to this thread's composer from outside (see handleCaptureDrop): shown once above the box.
  const notice = useComposerStore((s) => ownValue(s.notices, threadId))
  useEffect(() => {
    if (notice === undefined) return
    const line = useComposerStore.getState().takeNotice(threadId)
    if (typeof line === 'object') setNote(line)
    else if (line !== undefined) setError(line || null) // an empty line clears the last one
  }, [notice, threadId])
  useEffect(() => {
    if (replyFocus) startTyping(taRef.current)
  }, [replyFocus])
  const startsEmpty = starter !== undefined
  useChipUpkeep({ chips, chipsRef, leftNote, setNote })
  useEffect(() => {
    if (useComposerStore.getState().takeReplyFocus(threadId) || startsEmpty) taRef.current?.focus()
  }, [threadId, startsEmpty])
  // The "waiting for the upload" line goes once the upload has settled (ready, failed or removed)
  useEffect(() => {
    if (!uploading) setNote((n) => (n?.text.startsWith('Waiting for the upload') ? null : n))
  }, [uploading])
  // and the one about a photo on its way, once it has come, failed or is no longer waited for
  useEffect(() => {
    if (!picking) setNote((n) => (n?.text.startsWith(PICK_WAIT) ? null : n))
  }, [picking])
  useCompactNote(threadId, note, () => setNote(null))
  const suggestion = useNextMessage(
    threadId,
    taRef,
    text,
    setText,
    loaded &&
      !starter &&
      !editingWaiting &&
      !carries &&
      !chips.length &&
      !replyTarget &&
      !holdsKey.current &&
      !note &&
      !error &&
      !stop.can &&
      !stop.busy &&
      !picker.open &&
      !mentions.open,
  )
  const focusPadding = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) taRef.current?.focus({ preventScroll: true })
  }
  return (
    <div
      className="composer-root relative mx-auto w-full max-w-[var(--chat-w,760px)] shrink-0 px-3 pt-2 pb-[max(0.5rem,var(--safe-b))]"
      data-testid="composer"
      data-inline={inline || undefined}
    >
      <SlashPicker picker={picker} onChoose={(it) => void choose(it)} />
      <ThreadMentionPicker picker={mentions} threadId={threadId} />
      <FolderCard threadId={threadId} files={client.files} />
      {/* the shelf: one strip joined to the message box, waiting messages first; on an iPhone, then what is saved for later */}
      <div className="composer-shelf -mb-px mx-3 max-h-[min(10.75rem,40dvh)] divide-y divide-line overflow-y-auto rounded-t-card border border-b-0 border-line bg-surface empty:hidden">
        <WaitingMessages
          key={`waiting-${threadId}`}
          threadId={threadId}
          onEdit={(id, words) => void waitingEdit.start(id, words)}
          onCancel={waitingEdit.cancel}
          onWithdrawn={(words, notes) => void waitingEdit.takeBack(words, notes)}
        />
        {att.iosWeb && !editingWaiting && (
          <AsideDrafts
            key={threadId}
            drafts={asides}
            text={text}
            onPutBack={(id) => void aside.putBack(id)}
            onDelete={(id) => void aside.remove(id)}
          />
        )}
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the card extends the textarea's pointer target */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the textarea itself remains the keyboard target */}
      <div
        className="composer-card rounded-bubble border border-line bg-surface p-1.5 focus-within:border-text-2"
        onClick={focusPadding}
      >
        {heldKey?.threadId === threadId && (
          <PastedKeyLine
            key={heldKey.n}
            threadId={threadId}
            text={heldKey.text}
            canSave={canSaveKey}
            unmade={starter !== undefined}
            onPaste={() => {
              setHeldKey(null)
              att.pasteHeld(heldKey.text)
            }}
            onDone={({ next, said }) => {
              setHeldKey(null)
              if (next) holdKey(next)
              if (said) setNote({ kind: 'ok', text: said })
            }}
          />
        )}
        {note && <NoteLine note={note} />}
        {heldFor && (
          <HeldSendBar what={heldFor} onCancel={() => useComposerStore.getState().setHeldSend(threadId, undefined)} />
        )}
        {picking && !heldFor && <PickingBar what={picking} onStop={att.stopWaiting} />}
        {error && <ErrorLine error={error} />}
        {uploading && files.length > 1 && (
          <p role="status" className="m-0 mb-2 text-sm text-text-2">
            Uploading file {files.filter((c) => c.state !== 'uploading').length + 1} of {files.length}
          </p>
        )}
        {pastedFile && (
          <PastedFileBar
            failed={pastedFile.state === 'error'}
            onUndo={restorablePaste ? () => att.removeFileChip(restorablePaste) : undefined}
          />
        )}
        {tooLong && (
          <TooLongBar length={text.length} uploading={uploading} onSendAsFile={() => void att.sendAsFile()} />
        )}
        {quotes.length > 0 && <QuoteList quotes={quotes} onRemove={(id) => removeQuote(threadId, id)} />}
        {replyTarget && <ReplyBar target={replyTarget} onCancel={() => setReplyTo(threadId, undefined)} />}
        {chips.length > 0 && (
          <ChipList
            chips={chips}
            chipsRef={chipsRef}
            client={client}
            threadId={threadId}
            keepAndClear={att.keepAndClear}
            removeFileChip={(chip) => att.removeFileChip(chip, true)}
          />
        )}

        <ComposerToolbar
          suggestion={suggestion}
          placeholder={placeholder}
          text={text}
          setText={setText}
          clearNote={() => setNote(null)}
          taRef={taRef}
          syncFromDom={syncFromDom}
          onTyped={warm}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          picker={picker}
          mentions={mentions}
          menuOpen={att.menuOpen}
          setMenuOpen={att.setMenuOpen}
          choseOnce={att.choseOnce}
          pickerRef={att.pickerRef}
          onPick={att.onPick}
          choosePicker={att.choosePicker}
          iosWeb={att.iosWeb}
          canSetAside={canSetAside}
          onSetAside={() => void aside.setAside()}
          saved={att.iosWeb || editingWaiting ? EMPTY_ASIDES : asides}
          onPutBack={(id) => void aside.putBack(id)}
          onDeleteSaved={(id) => void aside.remove(id)}
          canSend={canSend}
          canHold={canHold && !heldFor}
          waiting={picking ? `Waiting for your ${picking}` : uploading ? 'Waiting for the upload' : undefined}
          tooLong={tooLong}
          stop={stop}
          onSend={submit}
        />
      </div>
    </div>
  )
}
