// Sending the box: a message with its ready attachments, or a typed session control. The words are taken off the box
// first and handed back (with the chips) if the send fails.

import { ownValue } from '@talos-app/protocol'
import {
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  useLayoutEffect,
  useRef,
} from 'react'
import { announce } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE, sendResultWords } from '../../lib/announceText.ts'
import { type TalosClient, TalosClientError } from '../../lib/client.ts'
import { getPlatform, playChatSound, unlockChatAudio } from '../../lib/platform.ts'
import { MAX_MESSAGE_CHARS } from '../../lib/socketClient.ts'
import type { Storage as AppStorage } from '../../lib/storage.ts'
import { fileKey, messageFileLimit, NO_ROOM } from '../../lib/waitingFiles.ts'
import type { useSessionController } from '../session/store.ts'
import type { PhonePick, ReplyTarget } from './composerStore.ts'
import {
  type Chip,
  composerResets,
  endFirst,
  giveBackFirst,
  keepFirst,
  keepSendFailure,
  saveDraft,
  takeFirst,
  useComposerStore,
} from './composerStore.ts'
import { dropKept, holdWords } from './fileWords.ts'
import { composeWithQuotes, type TerminalQuote } from './terminalQuote.ts'
import { moveBox, ThreadNotMade, type ThreadStarter } from './threadStarter.ts'
import { fileBudgetNote, MAX_MESSAGE_NOTES, removeNotesToSendWords, removeToSendWords } from './uploadError.ts'
import { dropStoredReply } from './useReplyQuote.ts'

// Zero-width space, ZWNJ, ZWJ, word joiner and BOM: JS trim() keeps them, yet a draft of only these shows nothing.
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff]/g
export const hasWords = (s: string) => s.replace(INVISIBLE, '').trim().length > 0

/** How the note about a pick still on its way begins; it goes once the pick is over. */
export const PICK_WAIT = 'Waiting for your'
export const NOT_SENT = "Couldn't send. Your message is still here. Try again."
const KEY_LEFT = 'The key you pasted was not kept. Paste it again.'
/** Said for the owner when a note goes without a word: the agent gets a message, and a list has a line to show. */
const NOTE_ALONE = 'Here is a note.'
export type Note = { kind: 'ok' | 'pending' | 'error'; text: string }

export function useComposerSend(o: {
  client: TalosClient
  /** Makes the thread this box's first message goes to. Absent: the thread is there. */
  starter?: ThreadStarter | undefined
  storage: AppStorage
  threadId: string
  /** The stored draft is in the box. */
  loaded: boolean
  filesLoaded: boolean
  text: string
  taRef: RefObject<HTMLTextAreaElement | null>
  chips: Chip[]
  /** Picks the iPhone app has not answered yet: Send waits for them too. */
  picks: PhonePick[]
  /** Terminal output quoted into this thread's draft: it goes out after the typed words. */
  quotes: TerminalQuote[]
  setChips: (next: Chip[] | ((cur: Chip[]) => Chip[])) => void
  replyTarget: ReplyTarget | undefined
  setReplyTo: (threadId: string, target: ReplyTarget | undefined) => void
  session: ReturnType<typeof useSessionController>
  setText: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string | null>>
  setNote: Dispatch<SetStateAction<Note | null>>
  /** The "not sent" note is showing. */
  leftNote: MutableRefObject<boolean>
  /** A pasted key waits above the box. Only that there is one is known here, never the key. */
  holdsKey: MutableRefObject<boolean>
  keepFocus: (blurOnPhone?: boolean) => void
  emptyBox: () => void
}) {
  const {
    client,
    starter,
    storage,
    threadId,
    loaded,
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
  } = o
  const generation = useRef(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: leaving this thread invalidates its pending sends
  useLayoutEffect(
    () => () => {
      generation.current++
    },
    [threadId],
  )
  const ready = chips.filter((c) => c.state === 'ready' && (c.ref || c.memory || c.local))
  const uploading = chips.some((c) => c.state === 'uploading')
  const picking = picks[0]?.what
  // the trimmed text, as send() counts it: a full-length message with a trailing newline still goes as a message
  const tooLong = text.trim().length > MAX_MESSAGE_CHARS
  // The first message of a new thread is kept in the stored draft while the thread is made: not before that draft was read
  const canStart = (!client.attachmentStorage || o.filesLoaded) && (!starter || (starter.can && loaded))
  const full = chips.some((c) => c.note === NO_ROOM)
  const canSend =
    !full && (hasWords(text) || ready.length > 0 || quotes.length > 0) && !uploading && !picking && canStart

  /** Send can be pressed now and goes once the file is there. */
  const canHold = !full && (uploading || picking !== undefined) && canStart

  // What only a message can take along. A failed upload is not in it: it cannot go, and is said instead (noteNotUploaded).
  // Nor is a reply quote where skills are typed into the session: Send types them too, and the quote stays in the box.
  const carries =
    uploading ||
    picking !== undefined ||
    ready.length > 0 ||
    quotes.length > 0 ||
    (replyTarget !== undefined && !session.typesIntoSession(threadId))

  /** A file that failed to upload was left behind: it stays in the box, with a line saying so. False when there is none. */
  const noteNotUploaded = (): boolean => {
    const left = (ownValue(useComposerStore.getState().chips, threadId) ?? []).filter((c) => c.state === 'error')
    if (left.length === 0) return false
    leftNote.current = true
    setNote({
      kind: 'error',
      text:
        left.length === 1
          ? "A file didn't upload and was not sent. Remove it or add it again."
          : `${left.length} files didn't upload and were not sent. Remove them or add them again.`,
    })
    return true
  }

  /**
   * Resolves true when a message was accepted (sent or queued); not when it was refused, had to wait, or ran as a command.
   * `byItself`: a held message goes now (useHeldSend.ts), and the owner may be typing in another field.
   */
  const send = async (byItself = false) => {
    if (!canStart || full) return
    const startedIn = generation.current
    const refocus = (blurOnPhone?: boolean) => {
      const at = document.activeElement
      if (!byItself || !at || at === document.body || at === taRef.current) keepFocus(blurOnPhone)
    }
    const sentText = taRef.current?.value ?? text
    if (picking || uploading) {
      // A text over the cap could not go anyway (it may be waiting for its own .txt copy): say only what it waits for
      if (sentText.trim().length > MAX_MESSAGE_CHARS) {
        setNote({
          kind: 'pending',
          text: picking ? `${PICK_WAIT} ${picking}.` : 'Waiting for the upload to finish.',
        })
        return
      }
      // Enter or a tap on Send while a file is still on its way: the words stay in the box, and go with the file once it is there
      setNote(null)
      setError(null)
      unlockChatAudio() // while there is a tap to unlock it with
      useComposerStore
        .getState()
        .setHeldSend(threadId, { text: sentText, chips, picked: picking !== undefined, quotes, replyTarget })
      return
    }
    if (!(hasWords(sentText) || ready.length > 0 || quotes.length > 0)) return
    // Over the protocol's cap: nothing is cleared or queued (a retry could never work). The box offers "Send as a text file".
    if (sentText.trim().length > MAX_MESSAGE_CHARS) return
    // Whatever put the files there (a retry, files taken back with Edit): a message over the limit is never queued.
    const attachments = ready.flatMap((c) => c.ref ?? c.local?.ref ?? [])
    // The connection can drop between a successful upload and Send. Keep its preview and id, too.
    const offline = client.attachmentStorage && client.store.getState().connection !== 'online'
    const local = ready.flatMap((c) => {
      if (c.local) return [c.local]
      return offline && c.file && c.ref ? [{ file: c.file, ref: c.ref }] : []
    })
    const refs = ready.flatMap((c) => c.memory ?? [])
    const limit = messageFileLimit(client.store.getState())
    if (attachments.length > limit) {
      setError(removeToSendWords(attachments.length - limit, limit))
      return
    }
    const budgetNote = fileBudgetNote(attachments)
    if (budgetNote) {
      setError(budgetNote)
      return
    }
    if (refs.length > MAX_MESSAGE_NOTES) {
      setError(removeNotesToSendWords(refs.length - MAX_MESSAGE_NOTES))
      return
    }
    const composed = composeWithQuotes(sentText, quotes)
    if (!composed.ok) {
      setError(composed.message)
      return
    }
    const body = !hasWords(composed.text) && refs.length > 0 && attachments.length === 0 ? NOTE_ALONE : composed.text
    // Page text and file names go through the shared-page wrapper, never into the typed message.
    const pages = ready.flatMap((c) => c.page ?? [])
    const shareContent =
      pages.length <= 1
        ? pages[0]
        : {
            text: pages.map((p) => [p.text, p.title, p.url].join('\n')).join('\n\n'),
          }
    if ((shareContent?.text?.length ?? 0) > 32000) {
      setError('Too many page details for one message. Remove a picture and try again.')
      return
    }
    const sentQuotes = quotes
    // CC-C3: /compact, /clear, /model x ... typed out run as session controls when the mod's list knows them.
    const typed = !starter && ready.length === 0 && sentQuotes.length === 0 ? session.typed(threadId, body) : null
    if (typed) {
      emptyBox()
      setText('')
      void saveDraft(storage, threadId, '')
      const typedResets = composerResets()
      const o = await typed()
      // A sign-out wiped the composer while the command ran: the previous owner's words are not given back.
      if (composerResets() !== typedResets) return
      if (generation.current !== startedIn) {
        // The owner left the thread while the command ran: this box is gone. A refused command waits in the store for
        // its own thread's box, like a failed message; a command that went through leaves nothing behind.
        if (o.kind === 'error' && (o.local || o.giveBack)) {
          useComposerStore.getState().addSendFailure(threadId, sentText, o.text)
          void keepSendFailure(storage, threadId)
        }
        return
      }
      if (o.kind === 'error' || !typed.skill || !noteNotUploaded()) setNote(o)
      if (o.kind === 'error' && (o.local || o.giveBack))
        setText((cur) => (cur.trim() ? `${sentText}\n\n${cur}` : sentText))
      return
    }
    const resetsAtStart = composerResets()
    // A photo that failed to upload is not sent, and must not vanish unseen: it stays, with a line saying so.
    const left = chips.filter((c) => c.state === 'error')
    const slow = starter !== undefined || local.length > 0
    const first = keepFirst(storage, threadId, sentText, ready, slow)
    setError(null)
    emptyBox()
    setText('')
    setChips(left.map((c) => ({ ...c, told: true as const })))
    if (sentQuotes.length > 0) useComposerStore.getState().clearQuotes(threadId)
    noteNotUploaded()
    unlockChatAudio()
    getPlatform().haptic('light')
    refocus()
    // Until the send is answered those files are in no chip list: an open of the thread must not put their words back.
    const fileKeys = ready.filter((c) => c.fromText !== undefined).map((c) => c.key)
    const release = holdWords(threadId, fileKeys)
    /** Nothing went out: the sent files are back in the box, and the ones left behind are part of its draft again. */
    const giveBack = (cur: Chip[]): Chip[] => [
      ...ready,
      ...cur.filter((c) => !ready.some((s) => s.key === c.key)).map(({ told: _, ...c }) => c),
    ]
    let accepted = false
    let to = threadId
    try {
      if (starter) {
        to = await starter.make(hasWords(sentText) ? sentText : body, attachments)
        if (composerResets() !== resetsAtStart) return // signed out meanwhile
      }
      const sending = client.sendMessage({
        threadId: to,
        text: body,
        attachments,
        ...(shareContent ? { shareContent } : {}),
        ...(local.length
          ? { waitingFiles: Object.fromEntries(local.map(({ ref, file }) => [ref.media_id, file])) }
          : {}),
        ...(starter ? {} : { draft: () => takeFirst(threadId, first) }),
        ...(refs.length > 0 ? { refs } : {}),
        ...(replyTarget ? { replyTo: replyTarget.id } : {}),
      })
      if (starter) {
        moveBox(threadId, to, generation.current === startedIn ? (taRef.current?.value ?? '') : '')
        if (generation.current === startedIn) {
          emptyBox()
          setText('')
          void saveDraft(storage, threadId, '').catch(() => {})
          // the held key stays behind with this box
          if (holdsKey.current) useComposerStore.getState().setNotice(to, KEY_LEFT)
        }
        starter.open(to)
      }
      // Not before the message is stored to go out: until then the draft is its only copy on this device.
      const sent = await sending
      const ended = endFirst(storage, threadId, first)
      if (slow) await ended
      accepted = true
      for (const c of ready) if (c.local) void storage.del('drafts', fileKey(threadId, c.key)).catch(() => {})
      // The box just empties, which says nothing to a screen reader. A failure shows in the box's own alert instead.
      if (sent.state === 'sent') playChatSound('send')
      announce(sendResultWords(sent.state, ANNOUNCE.sent), SOURCE.sent)
      // Accepted: the words kept aside for the files this send carried are in the message now. A file that was not sent (a
      // failed upload, one made while this waited) keeps its own entry, and so does every file of a send that fails.
      await dropKept(storage, threadId, fileKeys).catch(() => {})
      if (replyTarget && ownValue(useComposerStore.getState().replyTo, threadId) === replyTarget) {
        setReplyTo(threadId, undefined)
        await dropStoredReply(storage, threadId)
      }
    } catch (e) {
      // A sign-out wiped the composer while this was in flight: its words are not given back.
      if (composerResets() !== resetsAtStart) return
      const message =
        local.length > 0 && (e as Error)?.name === 'QuotaExceededError'
          ? NO_ROOM
          : e instanceof ThreadNotMade || (e instanceof TalosClientError && e.code === 'too_large')
            ? e.message
            : NOT_SENT
      const here = generation.current === startedIn && to === threadId
      if (to === threadId) giveBackFirst(threadId, first, here)
      else void endFirst(storage, threadId, first)
      if (!here) {
        // The owner left the thread while this was in flight: this box is gone. The words wait in the store for the
        // thread's box to take, with the failure line (see the effect that takes them).
        useComposerStore.getState().setChips(to, giveBack)
        useComposerStore.getState().addQuotes(to, sentQuotes)
        useComposerStore.getState().addSendFailure(to, sentText, message)
        void keepSendFailure(storage, to)
        // the files went along to the new thread: their words must not come back in this box too
        if (to !== threadId) void dropKept(storage, threadId, fileKeys).catch(() => {})
        return
      }
      // Nothing was queued: give the words back without losing what was typed while it was in flight. A merged text
      // over the cap just stays in the box for the owner to trim.
      setText((cur) => (cur.trim() ? `${sentText}\n\n${cur}` : sentText))
      // Chips attached while the send was in flight stay too.
      setChips(giveBack)
      useComposerStore.getState().addQuotes(threadId, sentQuotes)
      setError(message)
    } finally {
      release()
    }
    if (generation.current === startedIn) refocus(false) // after the send settles: focus back on a computer, but never a second keyboard drop on a phone
    return accepted
  }

  return { send, carries, noteNotUploaded, uploading, tooLong, canSend, canHold }
}
