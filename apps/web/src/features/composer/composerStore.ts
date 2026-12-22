// Composer drafts live in IndexedDB per thread and are emptied with the rest of the device's data when a session ends (an
// expiry included; only the queued messages survive that). What this store holds in memory (words of a failed send, a
// prefill, dropped files, attachments, a quote) is emptied on every session end, whatever the reason. Other features (the
// inbox item sheet's "Ask <agent>") prefill a thread's composer through `prefillComposer`.
import type { AttachmentRefT } from '@talos-app/protocol'
import { ownValue } from '@talos-app/protocol'
import { create } from 'zustand'
import type { TalosClient } from '../../lib/client.ts'
import { hostFrom } from '../../lib/hostWords.ts'
import { MAX_UPLOAD_BYTES } from '../../lib/socketClient.ts'
import type { Storage } from '../../lib/storage.ts'
import { forgetHeld } from './fileWords.ts'
import { quoteKey, type TerminalQuote } from './terminalQuote.ts'
import { tooBigNote, uploadFailureNote } from './uploadError.ts'

/** One attachment waiting to be sent. Kept per thread, outside the component, so a thread switch loses nothing. */
export type Chip = {
  key: string
  name: string
  state: 'uploading' | 'ready' | 'error'
  ref?: AttachmentRefT
  note?: string
  /** 0..1 while uploading (only when the client reports it). */
  progress?: number
  /** The bytes, kept so a failed upload can be retried. Not stored anywhere durable. */
  file?: File
  /** Set when this file is a message too long for the box ("Send as a text file"): the words it was made from. */
  fromText?: string
  /** True once those words are kept aside and the box has been emptied of them (see fileWords.ts). */
  kept?: boolean
}
/** A call to the iPhone app's own picker that has not answered yet (see useNativePick.ts). */
export type PhonePick = { key: string; what: 'photo' | 'file' }
export type SendFailure = { texts: string[]; message: string }
/** `mention` adds a file's `@path` after the draft on the same line (see files/mention.ts). */
export type Prefill = { text: string; mode: 'replace' | 'append' | 'mention' }
/** What a message is quoting: its id (sent as `reply_to`) and a short excerpt to show. */
export type ReplyTarget = { id: string; author: 'owner' | 'agent' | 'other'; excerpt: string }

type State = {
  prefill: Record<string, Prefill | undefined>
  /** `append` adds the text after what is already in the box (Edit on a failed message); the default replaces it. */
  prefillComposer(threadId: string, text: string, mode?: 'replace' | 'append' | 'mention'): void
  consumePrefill(threadId: string): Prefill | undefined
  /** Files dropped on the chat, waiting for that thread's composer to take them through its attach flow. */
  dropped: Record<string, File[]>
  /** `focus`: the box takes focus once the composer has taken them (a screenshot from the Mac app, ready for a line). */
  dropFiles(threadId: string, files: File[], opts?: { focus?: boolean }): void
  takeDropped(threadId: string): File[]
  dropFocus: Record<string, boolean | undefined>
  takeDropFocus(threadId: string): boolean
  chips: Record<string, Chip[]>
  setChips(threadId: string, next: Chip[] | ((cur: Chip[]) => Chip[])): void
  /** Picks the iPhone app has not answered yet, under the thread each was made in: Send waits for them. */
  picks: Record<string, PhonePick[]>
  addPick(threadId: string, pick: PhonePick): void
  hasPick(threadId: string, key: string): boolean
  endPick(threadId: string, key: string): void
  /** The owner stopped waiting: what those calls answer later is not attached. */
  clearPicks(threadId: string): void
  /** Sends that failed after the owner left their thread: the words in the order the sends failed, and the failure line. */
  sendFailure: Record<string, SendFailure | undefined>
  addSendFailure(threadId: string, text: string, message: string): void
  /** The thread's box takes the failed words and the line; they are not kept after that. */
  takeSendFailure(threadId: string): SendFailure | undefined
  /** A line for a thread's composer from outside it (a screenshot that did not fit): the box shows it as its error line, once. */
  notices: Record<string, string | undefined>
  setNotice(threadId: string, text: string): void
  takeNotice(threadId: string): string | undefined
  replyTo: Record<string, ReplyTarget | undefined>
  setReplyTo(threadId: string, target: ReplyTarget | undefined, opts?: { focus?: boolean }): void
  /** Terminal output the owner chose to quote, waiting in a thread's draft. In memory only; goes out inside the message on Send. */
  quotes: Record<string, TerminalQuote[]>
  addQuote(threadId: string, quote: TerminalQuote): void
  addQuotes(threadId: string, quotes: TerminalQuote[]): void
  removeQuote(threadId: string, id: string): void
  clearQuotes(threadId: string): void
  /** The thread whose box was last open: Main's terminal quotes go there. */
  lastBox: string | null
  setLastBox(threadId: string): void
  replyFocus: Record<string, boolean | undefined>
  takeReplyFocus(threadId: string): boolean
}

export const useComposerStore = create<State>((set, get) => ({
  prefill: {},
  prefillComposer(threadId, text, mode = 'replace') {
    set((s) => {
      // Mentions pile up: each tap on a file adds its @path to what waits, so none is lost before the chat is opened, and a
      // later Ask or append (or a mention after one) keeps the other's words rather than replacing them.
      const waiting = ownValue(s.prefill, threadId)
      // the same file tapped twice is one mention
      if (mode === 'mention' && waiting && ` ${waiting.text} `.includes(` ${text} `)) return s
      let next: Prefill = { text, mode }
      if (waiting?.mode === 'mention' && mode === 'mention') next = { text: `${waiting.text} ${text}`, mode }
      else if (waiting?.mode === 'mention')
        next = { text: `${text} ${waiting.text}`, mode } // the words, then the files
      else if (waiting && mode === 'mention') next = { text: `${waiting.text} ${text}`, mode: waiting.mode }
      return { prefill: { ...s.prefill, [threadId]: next } }
    })
  },
  dropped: {},
  dropFiles(threadId, files, opts) {
    if (files.length === 0) return
    set((s) => ({
      dropped: { ...s.dropped, [threadId]: [...(ownValue(s.dropped, threadId) ?? []), ...files] },
      ...(opts?.focus ? { dropFocus: { ...s.dropFocus, [threadId]: true } } : {}),
    }))
  },
  dropFocus: {},
  takeDropFocus(threadId) {
    const v = ownValue(get().dropFocus, threadId) === true
    if (v) set((s) => ({ dropFocus: { ...s.dropFocus, [threadId]: undefined } }))
    return v
  },
  takeDropped(threadId) {
    const v = ownValue(get().dropped, threadId) ?? []
    if (v.length > 0) set((s) => ({ dropped: { ...s.dropped, [threadId]: [] } }))
    return v
  },
  chips: {},
  setChips(threadId, next) {
    set((s) => {
      const cur = ownValue(s.chips, threadId) ?? []
      const v = typeof next === 'function' ? next(cur) : next
      return { chips: { ...s.chips, [threadId]: v } }
    })
  },
  picks: {},
  addPick(threadId, pick) {
    set((s) => ({ picks: { ...s.picks, [threadId]: [...(ownValue(s.picks, threadId) ?? []), pick] } }))
  },
  hasPick(threadId, key) {
    return (ownValue(get().picks, threadId) ?? []).some((p) => p.key === key)
  },
  endPick(threadId, key) {
    set((s) => ({
      picks: { ...s.picks, [threadId]: (ownValue(s.picks, threadId) ?? []).filter((p) => p.key !== key) },
    }))
  },
  clearPicks(threadId) {
    set((s) => ({ picks: { ...s.picks, [threadId]: [] } }))
  },
  sendFailure: {},
  addSendFailure(threadId, text, message) {
    set((s) => ({
      sendFailure: {
        ...s.sendFailure,
        [threadId]: { texts: [...(ownValue(s.sendFailure, threadId)?.texts ?? []), text], message },
      },
    }))
  },
  takeSendFailure(threadId) {
    const v = ownValue(get().sendFailure, threadId)
    if (v !== undefined) set((s) => ({ sendFailure: { ...s.sendFailure, [threadId]: undefined } }))
    return v
  },
  notices: {},
  setNotice(threadId, text) {
    set((s) => ({ notices: { ...s.notices, [threadId]: text } }))
  },
  takeNotice(threadId) {
    const v = ownValue(get().notices, threadId)
    if (v !== undefined) set((s) => ({ notices: { ...s.notices, [threadId]: undefined } }))
    return v
  },
  replyTo: {},
  setReplyTo(threadId, target, opts) {
    set((s) => ({
      replyTo: { ...s.replyTo, [threadId]: target },
      replyFocus: { ...s.replyFocus, [threadId]: target && opts?.focus },
    }))
  },
  quotes: {},
  addQuote(threadId, quote) {
    get().addQuotes(threadId, [quote])
  },
  addQuotes(threadId, quotes) {
    set((s) => {
      const cur = ownValue(s.quotes, threadId) ?? []
      const seen = new Set(cur.map(quoteKey))
      const add = quotes.filter((q) => !seen.has(quoteKey(q)) && seen.add(quoteKey(q)))
      return add.length === 0 ? s : { quotes: { ...s.quotes, [threadId]: [...cur, ...add] } }
    })
  },
  removeQuote(threadId, id) {
    set((s) => ({
      quotes: { ...s.quotes, [threadId]: (ownValue(s.quotes, threadId) ?? []).filter((q) => q.id !== id) },
    }))
  },
  clearQuotes(threadId) {
    set((s) => ({ quotes: { ...s.quotes, [threadId]: [] } }))
  },
  lastBox: null,
  setLastBox(threadId) {
    if (get().lastBox !== threadId) set({ lastBox: threadId })
  },
  replyFocus: {},
  takeReplyFocus(threadId) {
    const focus = ownValue(get().replyFocus, threadId) === true
    if (focus) set((s) => ({ replyFocus: { ...s.replyFocus, [threadId]: undefined } }))
    return focus
  },
  consumePrefill(threadId) {
    const v = ownValue(get().prefill, threadId)
    if (v !== undefined) set((s) => ({ prefill: { ...s.prefill, [threadId]: undefined } }))
    return v
  },
}))
/** Counts the wipes of the composer. A send or an attach loop notes it when it starts and gives up if it has changed. */
let resets = 0
export const composerResets = (): number => resets
/** A session end: nothing the previous owner put in a box (words, files, quotes) outlives the session. */
export const resetComposer = () => {
  resets++
  forgetHeld()
  editVer.clear()
  seenDraft.clear()
  otherTabDraft.clear()
  clearing.clear()
  sendEmptied.clear()
  writes.clear()
  loads.clear()
  cleanVer.clear()
  useComposerStore.setState(useComposerStore.getInitialState(), true)
}
export const prefillComposer = (threadId: string, text: string, mode?: 'replace' | 'append' | 'mention') =>
  useComposerStore.getState().prefillComposer(threadId, text, mode)

/** What this page last read from or wrote to a thread's stored draft: another tab's later write differs from it. */
const seenDraft = new Map<string, string>()
/** Threads whose stored draft is another tab's, kept past a send: this page's empty box is not written over it. */
const otherTabDraft = new Set<string>()
/** How many post-send clears are reading each thread's stored draft: an empty-box write in that gap would beat their check. */
const clearing = new Map<string, number>()
/** Threads whose box was just emptied by a Send: the first empty text the box reports is that send's doing, not an edit. */
const sendEmptied = new Set<string>()
/** Counts this page's own writes of a thread's draft, so a clear can tell that something newer than its read has landed. */
const writes = new Map<string, number>()
/** Counts reads of a thread's stored draft into a box, so a clear can tell that a box opened since it began has shown it. */
const loads = new Map<string, number>()
const bump = (m: Map<string, number>, k: string, by: number) => void m.set(k, (m.get(k) ?? 0) + by)

export async function loadDraft(storage: Storage, threadId: string): Promise<string> {
  const stored = (await storage.get<string>('drafts', threadId)) ?? ''
  seenDraft.set(threadId, stored)
  otherTabDraft.delete(threadId)
  bump(loads, threadId, 1)
  return stored
}
/**
 * After a send: empties the stored draft, unless another tab saved a different one since this page last read or wrote it
 * (that draft is not what was just sent). The decision is made after the read, against what this page knows by then. If the
 * owner typed, or this page wrote the draft, while the read was out, the box holds newer words than this clear saw: it leaves
 * the store and the box's edits alone, and those words are saved by their own timer, hide or thread switch.
 */
export async function clearDraftAfterSend(storage: Storage, threadId: string): Promise<void> {
  const settles = editVer.get(threadId) ?? 0
  const wrote = writes.get(threadId) ?? 0
  const loadedAt = loads.get(threadId) ?? 0
  sendEmptied.add(threadId)
  bump(clearing, threadId, 1)
  try {
    let stored: string
    try {
      stored = (await storage.get<string>('drafts', threadId)) ?? ''
    } catch {
      // the read failed: not knowing what is stored is not "no draft", so another tab's words are kept. The empty-box write
      // is held back like another tab's draft, or a save timer still pending from the last keystroke would delete them.
      // Not once this page has saved newer words, or opened the draft in a box again: deleting those must delete them. An
      // edit that was never saved does not count, or typing and deleting would still remove the other tab's draft.
      if ((writes.get(threadId) ?? 0) === wrote && (loads.get(threadId) ?? 0) === loadedAt) otherTabDraft.add(threadId)
      return
    }
    if ((editVer.get(threadId) ?? 0) !== settles || (writes.get(threadId) ?? 0) !== wrote) return
    if (stored === (seenDraft.get(threadId) ?? '') || stored === '') {
      seenDraft.set(threadId, '')
      try {
        await storage.del('drafts', threadId)
      } catch {
        noteDraftEdit(threadId) // the delete failed: the box stays unsaved, and its next save retries the empty draft
        return
      }
      cleanVer.set(threadId, Math.max(settles, cleanVer.get(threadId) ?? 0)) // never backwards past a save that landed
      return
    }
    // another tab's newer draft stays: the box's emptied text must not be saved over it. Nothing is settled here: edits made
    // while the read was out are still unsaved, and the empty-box write is held back by `otherTabDraft` instead.
    otherTabDraft.add(threadId)
  } finally {
    bump(clearing, threadId, -1)
  }
}

/**
 * Whether a thread's box holds words the device store does not. Every change of the box's text counts as an edit; any write or
 * delete of the draft that SUCCEEDS settles the edits made before it began, and only those. Nothing compares texts, so the
 * words of a send that failed come back as an edit even when they equal what was stored before Send emptied the draft.
 */
const editVer = new Map<string, number>()
const cleanVer = new Map<string, number>()
/** `text` is the box's new text. The empty text a Send leaves behind is not an edit: the post-send clear settles the draft. */
export function noteDraftEdit(threadId: string, text?: string): void {
  if (text !== undefined && sendEmptied.delete(threadId) && text === '') return
  bump(editVer, threadId, 1)
}
export const draftUnsaved = (threadId: string): boolean =>
  (editVer.get(threadId) ?? 0) !== (cleanVer.get(threadId) ?? 0)

/**
 * `sync`: the page is going away (pagehide, hidden). IndexedDB has no synchronous write and drops one issued while the page
 * unloads, so this goes through `putSync`, which also leaves a copy the next page's first read picks up (storage.ts). A
 * delete has no synchronous form, so an empty draft is written as an empty string, which reads as no draft.
 */
export async function saveDraft(storage: Storage, threadId: string, text: string, sync = false): Promise<void> {
  const settles = editVer.get(threadId) ?? 0
  // the post-send clear settles the edits itself, once its delete has succeeded
  if (!text && (clearing.get(threadId) ?? 0) > 0) return
  if (!text && otherTabDraft.has(threadId)) {
    cleanVer.set(threadId, settles)
    return
  }
  otherTabDraft.delete(threadId)
  seenDraft.set(threadId, text)
  bump(writes, threadId, 1)
  if (sync && storage.putSync) storage.putSync('drafts', threadId, text)
  else if (text) await storage.put('drafts', threadId, text)
  else await storage.del('drafts', threadId)
  cleanVer.set(threadId, settles)
}

export const EMPTY_CHIPS: Chip[] = []
export const EMPTY_QUOTES: TerminalQuote[] = []
export const EMPTY_PICKS: PhonePick[] = []

const aborts = new Map<string, AbortController>()

/**
 * An upload with no progress for this long gives up, so an answer that never comes (a relay hiccup, a dropped connection, a
 * request the network lost) cannot hold the chip at "uploading" and the message box with it (the owner, 2026-11-20). Every
 * progress report starts the wait again, so a large file on a slow link is never cut off while it is still moving.
 */
export const UPLOAD_STALL_MS = 30_000
/**
 * Progress counts bytes the phone has handed to its network stack, not bytes the relay has: at 100% a few megabytes can
 * still be queued on a slow uplink, with no progress event while they drain. So once progress reaches 100% the wait for the
 * answer grows with the file (up to 8 MB of it, at 50 KB/s), on top of the stall time. A 4 MB photo waits about 1 min 54 s.
 */
export function answerWaitMs(size: number): number {
  return UPLOAD_STALL_MS + Math.round((Math.min(size, 8 * 1024 * 1024) / 50_000) * 1000)
}
const STALL_NOTE = "Couldn't upload: no answer. Retry or remove it."

export const newChipKey = (name: string): string => `${name}-${Date.now()}-${Math.random()}`

/** Uploads one file into a thread's chips. Resolves true when it is ready; false when it failed or was cancelled. */
export async function uploadChip(
  client: TalosClient,
  threadId: string,
  file: File,
  existingKey?: string,
  fromText?: string,
  newKey?: string,
): Promise<boolean> {
  const { setChips } = useComposerStore.getState()
  const key = existingKey ?? newKey ?? newChipKey(file.name)
  const patch = (p: Partial<Chip>) => setChips(threadId, (c) => c.map((x) => (x.key === key ? { ...x, ...p } : x)))
  if (file.size > MAX_UPLOAD_BYTES) {
    const chip: Chip = { key, name: file.name, state: 'error', note: tooBigNote(), ...(fromText ? { fromText } : {}) }
    setChips(threadId, (c) => (existingKey ? c.map((x) => (x.key === key ? chip : x)) : [...c, chip]))
    return false
  }
  const chip: Chip = {
    key,
    name: file.name,
    state: 'uploading',
    progress: 0,
    file,
    ...(fromText ? { fromText } : {}),
  }
  setChips(threadId, (c) => (existingKey ? c.map((x) => (x.key === key ? chip : x)) : [...c, chip]))
  const ctl = new AbortController()
  aborts.set(key, ctl)
  // The stall wait: raced as well as signalled (with no progress reports, as on a plain fetch, it bounds the whole upload), so an upload that never answers and ignores its signal cannot hold the chip.
  let stalled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let giveUp: () => void = () => {}
  const stall = new Promise<never>((_, reject) => {
    giveUp = () => reject(new Error('stalled'))
  })
  stall.catch(() => {}) // handled by the race below; never an unhandled rejection
  const arm = (ms = UPLOAD_STALL_MS) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      ctl.abort()
      giveUp()
    }, ms)
  }
  arm()
  try {
    const ref = await Promise.race([
      client.uploadMedia(file, {
        name: file.name,
        signal: ctl.signal,
        onProgress: (f) => {
          arm(f >= 1 ? answerWaitMs(file.size) : UPLOAD_STALL_MS)
          patch({ progress: f })
        },
      }),
      stall,
    ])
    if (ctl.signal.aborted) return false
    patch({ state: 'ready', ref, progress: 1 })
    return true
  } catch (e) {
    if (stalled) {
      patch({ state: 'error', note: STALL_NOTE })
      return false
    }
    if (ctl.signal.aborted) return false // cancelled: the chip is already gone
    const note = uploadFailureNote(e, hostFrom(client.store.getState().presence.features))
    patch({ state: 'error', ...(note ? { note } : {}) })
    return false
  } finally {
    clearTimeout(timer)
    aborts.delete(key)
  }
}

/** Removes a chip; an upload still in flight is cancelled. */
export function removeChip(threadId: string, key: string): void {
  aborts.get(key)?.abort()
  aborts.delete(key)
  useComposerStore.getState().setChips(threadId, (c) => c.filter((x) => x.key !== key))
}
