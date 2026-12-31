// Composer drafts live in IndexedDB per thread and are emptied with the rest of the device's data when a session ends (an
// expiry included; only the queued messages survive that). What this store holds in memory (words of a failed send, a
// prefill, dropped files, attachments, a quote) is emptied on every session end, whatever the reason. Other features (the
// inbox item sheet's "Ask <agent>") prefill a thread's composer through `prefillComposer`.
import type { AttachmentRefT, MessageRefT, ShareContentT } from '@talos-app/protocol'
import { ownValue } from '@talos-app/protocol'
import { create } from 'zustand'
import type { TalosClient } from '../../lib/client.ts'
import { hostFrom } from '../../lib/hostWords.ts'
import { prepareImageForAttachment } from '../../lib/imageCompression.ts'
import { MAX_UPLOAD_BYTES } from '../../lib/socketClient.ts'
import type { DraftSwap, Storage } from '../../lib/storage.ts'
import { UploadStalledError, uploadWithStallLimit } from '../../lib/uploadStall.ts'
import { fileKey, interrupted, keepFile, type LocalFile, NO_ROOM } from '../../lib/waitingFiles.ts'
import { useWaitingEditStore } from '../threads/waitingEditStore.ts'
import { exclusive, forgetHeld } from './fileWords.ts'
import type { Mark } from './ImageAnnotationOverlay.tsx'
import { quoteKey, type TerminalQuote } from './terminalQuote.ts'
import { tooBigNote, uploadFailureNote } from './uploadError.ts'
import type { AsideDraft } from './useAsideDrafts.ts'

// Until a dropped picture reaches its chip, keep the page details with that File only.
export const browserPictures = new WeakMap<File, ShareContentT>()

/** One attachment waiting to be sent. Kept per thread, outside the component, so a thread switch loses nothing. */
export type Chip = {
  key: string
  name: string
  state: 'uploading' | 'ready' | 'error'
  ref?: AttachmentRefT
  page?: ShareContentT
  local?: LocalFile
  /** A note from Memory instead of a file: always ready, with nothing to upload (see noteChip). */
  memory?: MessageRefT
  note?: string
  /** A photo being made smaller before its upload starts (`state` is already 'uploading', so Send waits). */
  preparing?: boolean
  /** 0..1 while uploading (only when the client reports it). */
  progress?: number
  /** The bytes, kept so a failed upload can be retried. */
  file?: File
  /** Set when this file is a message too long for the box ("Send as a text file"): the words it was made from. */
  fromText?: string
  /** True once those words are kept aside and the box has been emptied of them (see fileWords.ts). */
  kept?: boolean
  /** Insert before the selection if the draft is still the same. */
  paste?: { draft: string; start: number }
  /** The file itself is gone (a restart cut its upload off, or the relay let it go): only attaching it again helps. */
  lost?: true
  /** A Send went without this file and said so: a restart does not bring it up again. */
  told?: true
  /**
   * The marks drawn on this picture so far, set while the drawing editor is open on it. Kept here so leaving the thread (Back, a
   * swipe, a tapped notification) loses none: the editor opens again with them when the thread does.
   */
  drawing?: readonly Mark[] | undefined
  /** When the file was uploaded, for one put back from a draft that was set aside (else useChipRefs notes the time). */
  at?: number
}
/** A call to the iPhone app's own picker that has not answered yet (see useNativePick.ts). */
export type PhonePick = { key: string; what: 'photo' | 'file' }
/** A lost file can not be retried and never goes out: it must not keep the owner from attaching it again. A note is no file. */
export const takesSlot = (c: Chip): boolean => !c.lost && !c.memory
/** A folder dropped on the thread, on its way through FolderCard.tsx. */
export type FolderDrop = {
  /** The Mac app's id for this drop. */
  drop: string
  name: string
  /** Where the folder is that the Mac counted; empty in the home folder. */
  place?: string
  phase: 'new' | 'counting' | 'ask' | 'copying'
  files?: number
  leftOut?: number
  /** The folder was no longer what the card said, so it asks again. */
  changed?: boolean
}
/** `kept`: the words as the thread's stored draft holds them, in front of the rest (see keepSendFailure). */
export type SendFailure = { texts: string[]; message: string; kept?: string }
/**
 * `mention` adds a file's `@path` after the draft on the same line (see files/mention.ts). `instead`: a box that holds exactly one of
 * these texts, offered earlier and not touched since, takes the new text in its place.
 */
export type Prefill = { text: string; mode: 'replace' | 'append' | 'mention'; instead?: readonly string[] }
/** What a message is quoting: its id (sent as `reply_to`) and a short excerpt to show. */
export type ReplyTarget = { id: string; author: 'owner' | 'agent' | 'other'; excerpt: string }

/** Send was pressed while a file was still on its way: what the box held then. It goes by itself once the file is there (useHeldSend.ts). */
export type HeldSend = {
  text: string
  chips: Chip[]
  /** The phone was still getting a file, which has no chip yet. */
  picked: boolean
  quotes: TerminalQuote[]
  replyTarget: ReplyTarget | undefined
}

type ComposerNotice = string | { kind: 'ok'; text: string }

type State = {
  prefill: Record<string, Prefill | undefined>
  /** `append` adds the text after what is already in the box (Edit on a failed message); the default replaces it. */
  prefillComposer(threadId: string, text: string, mode?: Prefill['mode'], instead?: readonly string[]): void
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
  /**
   * A question card's answers that left this phone and were not refused, by card: the media ids each one held, none for a plain choice
   * (cards/QuestionFiles.tsx). Here so that a session end empties it with the chips.
   */
  answerTries: Record<string, readonly (readonly string[])[]>
  /** Picks the iPhone app has not answered yet, under the thread each was made in: Send waits for them. */
  picks: Record<string, PhonePick[]>
  addPick(threadId: string, pick: PhonePick): void
  hasPick(threadId: string, key: string): boolean
  endPick(threadId: string, key: string): void
  /** The owner stopped waiting: what those calls answer later is not attached. */
  clearPicks(threadId: string): void
  /** Per thread, while its box is open: leaving the thread ends it. */
  heldSends: Record<string, HeldSend | undefined>
  setHeldSend(threadId: string, held: HeldSend | undefined): void
  /** Sends that failed after the owner left their thread: the words in the order the sends failed, and the failure line. */
  sendFailure: Record<string, SendFailure | undefined>
  addSendFailure(threadId: string, text: string, message: string): void
  /** The thread's box takes the failed words and the line; they are not kept after that. */
  takeSendFailure(threadId: string): SendFailure | undefined
  /** A line for a thread's composer from outside it (a screenshot that did not fit): the box shows it once. */
  notices: Record<string, ComposerNotice | undefined>
  setNotice(threadId: string, text: ComposerNotice): void
  takeNotice(threadId: string): ComposerNotice | undefined
  /** The folder a thread's box is asking about, one at a time. */
  folders: Record<string, FolderDrop | undefined>
  setFolder(threadId: string, folder: FolderDrop | undefined): void
  replyTo: Record<string, ReplyTarget | undefined>
  setReplyTo(threadId: string, target: ReplyTarget | undefined, opts?: { focus?: boolean }): void
  /** Passages the owner chose to quote, waiting in a thread's draft. In memory only; goes out inside the message on Send. */
  quotes: Record<string, TerminalQuote[]>
  addQuotes(threadId: string, quotes: TerminalQuote[]): void
  removeQuote(threadId: string, id: string): void
  clearQuotes(threadId: string): void
  /** Drafts set aside in the open thread, as stored on this device (useAsideDrafts.ts). */
  asides: Record<string, AsideDraft[]>
  setAsides(threadId: string, drafts: AsideDraft[]): void
  /** The thread whose box was last open: Main's terminal quotes go there. */
  lastBox: string | null
  setLastBox(threadId: string): void
  replyFocus: Record<string, boolean | undefined>
  takeReplyFocus(threadId: string): boolean
}

export const useComposerStore = create<State>((set, get) => ({
  prefill: {},
  prefillComposer(threadId, text, mode = 'replace', instead) {
    set((s) => {
      // Mentions pile up: each tap on a file adds its @path to what waits, so none is lost before the chat is opened, and a
      // later Ask or append (or a mention after one) keeps the other's words rather than replacing them.
      const waiting = ownValue(s.prefill, threadId)
      // the same file tapped twice is one mention
      if (mode === 'mention' && waiting && ` ${waiting.text} `.includes(` ${text} `)) return s
      let next: Prefill = { text, mode, ...(instead ? { instead } : {}) }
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
  answerTries: {},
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
  heldSends: {},
  setHeldSend(threadId, held) {
    set((s) => ({ heldSends: { ...s.heldSends, [threadId]: held } }))
  },
  sendFailure: {},
  addSendFailure(threadId, text, message) {
    set((s) => {
      const cur = ownValue(s.sendFailure, threadId)
      return {
        sendFailure: { ...s.sendFailure, [threadId]: { ...cur, texts: [...(cur?.texts ?? []), text], message } },
      }
    })
  },
  takeSendFailure(threadId) {
    const v = ownValue(get().sendFailure, threadId)
    if (v !== undefined) set((s) => ({ sendFailure: { ...s.sendFailure, [threadId]: undefined } }))
    dropFirsts(threadId, (f) => f.failed === true) // their words are in the box from here on
    return v
  },
  folders: {},
  setFolder(threadId, folder) {
    set((s) => ({ folders: { ...s.folders, [threadId]: folder } }))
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
  asides: {},
  setAsides(threadId, drafts) {
    set((s) => ({ asides: { ...s.asides, [threadId]: drafts } }))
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
  for (const ctl of aborts.values()) ctl.abort() // an upload still running stops, and is not sent again by itself
  aborts.clear()
  forgetHeld()
  editVer.clear()
  seenDraft.clear()
  otherTabDraft.clear()
  clearing.clear()
  heldEmpty.clear()
  sendEmptied.clear()
  writes.clear()
  loads.clear()
  firsts.clear()
  cleanVer.clear()
  useComposerStore.setState(useComposerStore.getInitialState(), true)
  useWaitingEditStore.setState(useWaitingEditStore.getInitialState(), true)
}
export const prefillComposer = (threadId: string, text: string, mode?: Prefill['mode'], instead?: readonly string[]) =>
  useComposerStore.getState().prefillComposer(threadId, text, mode, instead)

/** What this page last read from or wrote to a thread's stored draft: another tab's later write differs from it. */
const seenDraft = new Map<string, string>()
/** Threads whose stored draft is another tab's, kept past a send: this page's empty box is not written over it. */
const otherTabDraft = new Set<string>()
/**
 * The newest post-send clear still reading each thread's stored draft, with the write and load counts it began at: an
 * empty-box write in that gap would beat its check.
 */
const clearing = new Map<string, { wrote: number; loadedAt: number }>()
/** The edit count at which a thread's box was empty and its save was held back: a clear may finish that deletion. */
const heldEmpty = new Map<string, number>()
/** Threads whose box was just emptied by a Send: the first empty text the box reports is that send's doing, not an edit. */
const sendEmptied = new Set<string>()
/** Counts this page's own writes of a thread's draft, so a clear can tell that something newer than its read has landed. */
const writes = new Map<string, number>()
/** Counts reads of a thread's stored draft into a box, so a clear can tell that a box opened since it began has shown it. */
const loads = new Map<string, number>()
const bump = (m: Map<string, number>, k: string, by: number) => void m.set(k, (m.get(k) ?? 0) + by)

export async function loadDraft(storage: Storage, threadId: string): Promise<string> {
  const stored = (await storage.get<string>('drafts', threadId)) ?? ''
  const known = stored === (seenDraft.get(threadId) ?? '')
  seenDraft.set(threadId, stored)
  otherTabDraft.delete(threadId)
  bump(loads, threadId, 1)
  const f = firsts.get(threadId)
  if (!f) return withoutFailed(threadId, stored)
  if (!known && stored !== wholeDraft(f)) f.rest = stored // another tab's newer draft: the box shows it, and the words stay in front of it
  return f.rest
}

/** A stored draft without the words of a failed send in front of it: the box takes those from memory, with the failure line. */
function withoutFailed(threadId: string, stored: string): string {
  const kept = ownValue(useComposerStore.getState().sendFailure, threadId)?.kept
  if (!kept) return stored
  if (stored === kept) return ''
  return stored.startsWith(`${kept}\n\n`) ? stored.slice(kept.length + 2) : stored
}

/** Threads whose box is on the screen: it takes the words of a failed send itself, and saves them. */
const openBoxes = new Set<string>()
export const noteBoxClosed = (threadId: string): void => void openBoxes.delete(threadId)

/**
 * A send failed after its box was gone: the words also go in front of the thread's stored draft, so they are still there when
 * the app is closed before the owner returns. Under the lock a box reads its draft in, so one that opens meanwhile waits.
 */
export function keepSendFailure(storage: Storage, threadId: string): Promise<void> {
  const reset = resets
  return exclusive(threadId, async () => {
    const failed = () => ownValue(useComposerStore.getState().sendFailure, threadId)
    if (!failed() || openBoxes.has(threadId) || firsts.has(threadId)) return // a first message is still in its stored draft
    const stored = (await storage.get<string>('drafts', threadId)) ?? ''
    const f = failed()
    if (!f || resets !== reset) return
    const kept = f.texts.join('\n\n')
    const rest = withoutFailed(threadId, stored)
    await saveDraft(storage, threadId, rest.trim() ? `${kept}\n\n${rest}` : kept)
    if (resets !== reset) return
    useComposerStore.setState((s) => {
      const now = ownValue(s.sendFailure, threadId)
      return now ? { sendFailure: { ...s.sendFailure, [threadId]: { ...now, kept } } } : s
    })
  }).catch(() => {}) // not stored: the words are still in this page
}

/**
 * Words typed in the Mac app's small chat and not sent, for this thread's box. Done only once they lie in the stored draft (or its box
 * has sent them): until then the Mac app keeps them and gives them again to the next page. Given twice, they are there once.
 */
export async function keepCarried(storage: Storage, threadId: string, words: string): Promise<void> {
  const reset = resets
  const sameOwner = () => {
    if (resets !== reset) throw new Error('signed out meanwhile')
  }
  const before = await exclusive(threadId, async () => {
    const stored = (await storage.get<string>('drafts', threadId)) ?? ''
    sameOwner()
    if (stored === words || stored.endsWith(`\n\n${words}`)) return undefined
    if (openBoxes.has(threadId)) {
      const edits = editVer.get(threadId) ?? 0
      prefillComposer(threadId, words, 'append')
      return edits
    }
    await saveDraft(storage, threadId, stored.trim() ? `${stored.trimEnd()}\n\n${words}` : words)
    sameOwner()
    return undefined
  })
  // an open box takes them, and saves them itself
  while (before !== undefined && (cleanVer.get(threadId) ?? 0) <= before) {
    await new Promise((r) => setTimeout(r, 100))
    sameOwner()
  }
}

/**
 * A message from Send until it is stored to go out (the first one of a new thread: until it is on its way into its thread).
 * `words` stay in the stored draft of its box, in front of `rest` (what the box holds now), so an app that is closed meanwhile
 * finds them there. A box that opens meanwhile shows only the rest. `files`: sent with it, and still in the stored list
 * (useChipRefs.ts). `out`: it is stored to go out, and its words are no part of the draft any more. `edits`: the edit count at Send.
 */
export type FirstMessage = { words: string; files: Chip[]; edits: number; failed?: true; out?: true }
type Waiting = { sends: FirstMessage[]; rest: string }
const firsts = new Map<string, Waiting>()
const wholeDraft = ({ sends, rest }: Waiting): string => {
  const words = sends.flatMap((f) => (f.out || !f.words ? [] : [f.words])).join('\n\n')
  return words && rest.trim() ? `${words}\n\n${rest}` : words || rest
}
export const firstFiles = (threadId: string): Chip[] => firsts.get(threadId)?.sends.flatMap((f) => f.files) ?? []
function dropFirsts(threadId: string, which: (f: FirstMessage) => boolean): void {
  const w = firsts.get(threadId)
  if (!w) return
  w.sends = w.sends.filter((f) => !which(f))
  if (w.sends.length === 0) firsts.delete(threadId)
}

/**
 * Send, just before the box is emptied. `now`: words not saved yet are saved at once (making a thread takes long). Else the save
 * the box has waiting does it, unless the message is stored first.
 */
export function keepFirst(
  storage: Storage,
  threadId: string,
  words: string,
  files: Chip[],
  now: boolean,
): FirstMessage {
  const f: FirstMessage = { words, files, edits: editVer.get(threadId) ?? 0 }
  const w = firsts.get(threadId) ?? { sends: [], rest: '' }
  w.sends.push(f)
  w.rest = ''
  firsts.set(threadId, w)
  const saved = !draftUnsaved(threadId) && (seenDraft.get(threadId) ?? '') === wholeDraft(w)
  sendEmptied.add(threadId)
  if (now && !saved) void saveDraft(storage, threadId, '', true).catch(() => {}) // not stored: the words are still in this page
  return f
}

/**
 * The message is being stored to go out: what the stored draft becomes in that same step. Until `done` a save of the box still
 * writes the words; one made in between is put right by `endFirst`. Of two sends stored at once only the first finds the draft
 * as it `was`: what the other would have made of it is not what is stored.
 */
export function takeFirst(threadId: string, f: FirstMessage): (DraftSwap & { done(): void }) | undefined {
  const w = firsts.get(threadId)
  if (!w?.sends.includes(f)) return undefined // a sign-out
  const wrote = writes.get(threadId) ?? 0
  const was = seenDraft.get(threadId) ?? ''
  const now = wholeDraft({ ...w, sends: w.sends.filter((x) => x !== f) })
  const changed = () => {
    if (firsts.get(threadId) === w && (writes.get(threadId) ?? 0) === wrote) seenDraft.set(threadId, now)
  }
  const done = () => {
    f.out = true
    // its uploaded files too, or an app closed now would find them in the box again; one still on this device goes in `endFirst`
    if (f.files.every((c) => c.local)) return
    f.files = f.files.filter((c) => c.local)
    useComposerStore.getState().setChips(threadId, (cur) => [...cur])
  }
  return { key: threadId, was, now, changed, done }
}

/** The message did not go. The words are the box's again: at once in the box they were sent from, else in the next one that takes them. */
export function giveBackFirst(threadId: string, f: FirstMessage, here: boolean): void {
  if (!firsts.get(threadId)?.sends.includes(f)) return
  sendEmptied.delete(threadId) // the box may never have shown itself empty: its next empty text is the owner's own deletion
  f.files = []
  if (here) dropFirsts(threadId, (x) => x === f)
  else f.failed = true
}

/** The message is stored to go out, or in its thread: only what came into the box after it stays in the stored draft. */
export async function endFirst(storage: Storage, threadId: string, f: FirstMessage): Promise<void> {
  const w = firsts.get(threadId)
  if (!w?.sends.includes(f)) return // a sign-out
  dropFirsts(threadId, (x) => x === f)
  if (f.files.length > 0) useComposerStore.getState().setChips(threadId, (cur) => [...cur]) // the stored list is written anew
  const next = wholeDraft(w)
  // another send is under way: emptying the draft here would mark words the box has not saved yet as saved
  if (!next && firsts.has(threadId) && draftUnsaved(threadId)) return
  const edits = editVer.get(threadId) ?? 0
  // newer words the box has not saved yet are not settled by this: its own save writes them
  if (!next) return clearDraftAfterSend(storage, threadId, edits === f.edits || !draftUnsaved(threadId) ? edits : -1)
  const wrote = writes.get(threadId) ?? 0
  const ours = seenDraft.get(threadId) ?? ''
  if (ours === next) return
  const reset = resets
  const twice = <T>(job: () => Promise<T>) => job().catch(job)
  try {
    const stored = (await twice(() => storage.get<string>('drafts', threadId))) ?? ''
    // a box that opened meanwhile has saved its own text, or another tab its draft: neither holds the sent words
    if (resets !== reset || (writes.get(threadId) ?? 0) !== wrote || stored !== ours) return
    seenDraft.set(threadId, next)
    bump(writes, threadId, 1)
    await twice(() => storage.put('drafts', threadId, next))
  } catch {
    if (resets === reset) noteDraftEdit(threadId) // the next save of the box writes over it
  }
}
/**
 * After a send: empties the stored draft, unless another tab saved a different one since this page last read or wrote it
 * (that draft is not what was just sent). The decision is made after the read, against what this page knows by then. If the
 * owner typed, or this page wrote the draft, while the read was out, the box holds newer words than this clear saw: it leaves
 * the store and the box's edits alone, and those words are saved by their own timer, hide or thread switch. Words typed and
 * deleted again are not newer words: their empty save was held back for this clear (`heldEmpty`), which finishes it. A failed
 * read is tried once more, or the part of the sent text that was already saved would come back in the box after a reload.
 * `sentAt`: the edit count this settles, where the box was emptied before (`endFirst`).
 */
export async function clearDraftAfterSend(storage: Storage, threadId: string, sentAt?: number): Promise<void> {
  if (firsts.has(threadId)) return saveDraft(storage, threadId, '') // a message under way stays
  const settles = sentAt ?? editVer.get(threadId) ?? 0
  const wrote = writes.get(threadId) ?? 0
  const loadedAt = loads.get(threadId) ?? 0
  const sentOver = seenDraft.get(threadId) ?? '' // what this page knew to be stored when it sent
  const reset = resets
  const read = async () => (await storage.get<string>('drafts', threadId)) ?? ''
  if (sentAt === undefined) sendEmptied.add(threadId)
  const mine = { wrote, loadedAt }
  clearing.set(threadId, mine)
  try {
    let stored: string
    try {
      stored = await read().catch((e) => {
        if (resets !== reset) throw e // a sign-out emptied everything meanwhile: there is nothing left to clear
        return read()
      })
    } catch {
      if (resets !== reset) return
      // the read failed twice: not knowing what is stored is not "no draft", so another tab's words are kept. The empty-box
      // write is held back like another tab's draft, or a save timer pending from the last keystroke would delete them.
      // Not once this page has saved newer words, or opened the draft in a box again: deleting those must delete them. An
      // edit that was never saved does not count, or typing and deleting would still remove the other tab's draft.
      if ((writes.get(threadId) ?? 0) === wrote && (loads.get(threadId) ?? 0) === loadedAt) otherTabDraft.add(threadId)
      return
    }
    if (resets !== reset || (writes.get(threadId) ?? 0) !== wrote) return
    const seen = seenDraft.get(threadId) ?? ''
    if (stored !== '' && stored !== seen) {
      // another tab's newer draft stays: the box's emptied text must not be saved over it. Nothing is settled here: edits made
      // while the read was out are still unsaved, and the empty-box write is held back by `otherTabDraft` instead.
      otherTabDraft.add(threadId)
      return
    }
    // a box opened since the Send shows this draft, and it is not what was sent: it is another tab's, and stays
    if (stored !== '' && stored !== sentOver) return
    const now = editVer.get(threadId) ?? 0
    if (now !== settles && heldEmpty.get(threadId) !== now) return
    seenDraft.set(threadId, '')
    try {
      await storage.del('drafts', threadId)
    } catch {
      noteDraftEdit(threadId) // the delete failed: the box stays unsaved, and its next save retries the empty draft
      return
    }
    cleanVer.set(threadId, Math.max(now, cleanVer.get(threadId) ?? 0)) // never backwards past a save that landed
  } finally {
    if (clearing.get(threadId) === mine) clearing.delete(threadId) // not a newer send's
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
/**
 * A box has just opened on this thread, empty. Edits counted before that belong to a box that is gone: it saved them as it
 * closed, or they were sent. Left unsettled (a post-send clear that never got its read), they would have this box write its
 * empty text over a draft another tab saved.
 */
export function noteBoxOpened(threadId: string): void {
  openBoxes.add(threadId)
  cleanVer.set(threadId, editVer.get(threadId) ?? 0)
  sendEmptied.delete(threadId) // the first empty text of this box is the owner's own deletion, not that Send's
}
export const draftUnsaved = (threadId: string): boolean =>
  (editVer.get(threadId) ?? 0) !== (cleanVer.get(threadId) ?? 0)

/**
 * `sync`: the page is going away (pagehide, hidden). IndexedDB has no synchronous write and drops one issued while the page
 * unloads, so this goes through `putSync`, which also leaves a copy the next page's first read picks up (storage.ts). A
 * delete has no synchronous form, so an empty draft is written as an empty string, which reads as no draft.
 */
export async function saveDraft(storage: Storage, threadId: string, boxText: string, sync = false): Promise<void> {
  const f = firsts.get(threadId)
  if (f) f.rest = boxText
  const text = f ? wholeDraft(f) : boxText
  const settles = editVer.get(threadId) ?? 0
  if (!text) heldEmpty.set(threadId, settles) // only read by a clear, and only while no write or newer edit follows
  // The post-send clear settles these edits itself, once its delete has succeeded. Not when this page has saved words or
  // opened the draft in a box since that send: the owner is deleting what the box showed, which needs no check, and the
  // clear's read may fail or never end.
  const clear = clearing.get(threadId)
  if (!text && clear && (writes.get(threadId) ?? 0) === clear.wrote && (loads.get(threadId) ?? 0) === clear.loadedAt)
    return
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
export const EMPTY_ASIDES: AsideDraft[] = []

const aborts = new Map<string, AbortController>()
const stopUpload = (key: string) => {
  aborts.get(key)?.abort()
  aborts.delete(key)
}

const STALL_NOTE = "Couldn't upload: no answer. Retry or remove it."

/** A photo that is not smaller by then goes up as it was picked. */
export const PREPARE_MAX_MS = 20_000
async function smallerPhoto(file: File): Promise<File> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooSlow = new Promise<File>((done) => {
    timer = setTimeout(() => done(file), PREPARE_MAX_MS)
  })
  try {
    return await Promise.race([prepareImageForAttachment(file), tooSlow])
  } catch {
    return file
  } finally {
    clearTimeout(timer)
  }
}

export const newChipKey = (name: string): string => `${name}-${Date.now()}-${Math.random()}`

/** A note from Memory as a chip. Its key is the note itself, so one attached twice is one chip. */
export const noteChip = (memory: MessageRefT, name: string): Chip => ({
  key: `note:${memory.root_id}/${memory.path}`,
  name,
  state: 'ready',
  memory,
})
/** Puts notes into a thread's box, each in place of an earlier copy of itself. */
export const attachNotes = (threadId: string, notes: Chip[]): void =>
  useComposerStore
    .getState()
    .setChips(threadId, (cur) => [...cur.filter((c) => !notes.some((n) => n.key === c.key)), ...notes])

/** The chip a file starts with: uploading (a `photo` is made smaller first), or refused at once for its size. */
const startChip = (key: string, file: File, fromText?: string, photo = false): Chip => ({
  key,
  name: file.name,
  page: browserPictures.get(file),
  ...(file.size > MAX_UPLOAD_BYTES
    ? { state: 'error', note: tooBigNote(file.size) }
    : { state: 'uploading', progress: 0, file, ...(photo ? { preparing: true } : {}) }),
  ...(fromText ? { fromText } : {}),
})
/** Adds a new chip. A file attached again takes the place of the lost one with its name (one for one). */
const addChip = (chips: Chip[], chip: Chip): Chip[] => {
  const again = chip.fromText === undefined ? chips.find((x) => x.lost && x.name === chip.name) : undefined
  return [...chips.filter((x) => x !== again), chip]
}

/**
 * Uploads files one by one. Every file has its chip before the first upload begins, so one that is still waiting is seen,
 * counts for the limit and is named after a restart. A file whose chip goes while it waits (removed, a session end) is skipped.
 * All of them are saved on this device meanwhile, a photo as it was picked, so an app closed during an upload loses none. An
 * upload waits only for its own file to be saved.
 */
export async function uploadChips(client: TalosClient, threadId: string, files: File[], photo = false): Promise<void> {
  const resetsAtStart = composerResets()
  const queue = files.map((file) => ({ file, chip: startChip(newChipKey(file.name), file, undefined, photo) }))
  useComposerStore.getState().setChips(threadId, (c) => queue.reduce((cur, q) => addChip(cur, q.chip), c))
  const storage = uploadStorage(client, threadId)
  const saves = storage && saveBatch(storage, threadId, queue)
  for (const { file, chip } of queue) {
    const save = saves?.get(chip.key)
    const saved = save && (await save)
    if (composerResets() !== resetsAtStart) return // a sign-out wiped the composer: the rest are not attached
    const now = ownValue(useComposerStore.getState().chips, threadId)?.find((x) => x.key === chip.key)
    if (now?.state === 'uploading')
      await uploadChip(client, threadId, file, chip.key, undefined, undefined, photo, saved)
    else stopUpload(chip.key)
  }
}

/** Saves files whose upload has yet to begin, one after another. The copy of one that is removed before its upload is over goes with it. */
function saveBatch(storage: Storage, threadId: string, queue: { file: File; chip: Chip }[]) {
  const saves = new Map<string, Promise<LocalFile | undefined>>()
  const waiting = queue.filter(({ chip }) => chip.state === 'uploading')
  for (const { chip } of waiting) {
    const ctl = new AbortController()
    aborts.set(chip.key, ctl)
    const drop = () => void storage.del('drafts', fileKey(threadId, chip.key)).catch(() => {})
    ctl.signal.addEventListener('abort', drop)
  }
  let bytes = 0
  let last: Promise<unknown> = Promise.resolve()
  for (const { file, chip } of waiting) {
    const save = last.then(async () => {
      const signal = aborts.get(chip.key)?.signal
      if (!signal) return undefined // removed, or signed out
      const local = await keepFile(storage, fileKey(threadId, chip.key), file, bytes, signal).catch(() => undefined)
      if (local) bytes += file.size // else no room: it goes up from memory, as long as the app is open
      return local
    })
    saves.set(chip.key, save)
    last = save
  }
  return saves
}

/** A question card uses the same chips but requires a completed upload before an answer. */
const uploadStorage = (client: TalosClient, threadId: string): Storage | undefined =>
  threadId.startsWith('question:') ? undefined : client.attachmentStorage

/** Uploads one file into a thread's chips, a `photo` made smaller first. Resolves true when it is ready; false when it failed or was cancelled. */
export async function uploadChip(
  client: TalosClient,
  threadId: string,
  picked: File,
  existingKey?: string,
  fromText?: string,
  newKey?: string,
  photo = false,
  saved?: LocalFile,
): Promise<boolean> {
  let file = picked
  const { setChips } = useComposerStore.getState()
  const key = existingKey ?? newKey ?? newChipKey(file.name)
  const patch = (p: Partial<Chip>) => setChips(threadId, (c) => c.map((x) => (x.key === key ? { ...x, ...p } : x)))
  const chip = startChip(key, file, fromText, photo)
  setChips(threadId, (c) =>
    existingKey
      ? c.map((x) =>
          x.key !== key ? x : x.paste ? { ...chip, paste: x.paste, kept: true } : { ...chip, page: x.page },
        )
      : addChip(c, chip),
  )
  if (chip.state === 'error') return false
  const ctl = (saved && aborts.get(key)) ?? new AbortController()
  aborts.set(key, ctl)
  if (photo) {
    const resetsAtStart = composerResets()
    file = await smallerPhoto(picked)
    if (ctl.signal.aborted) return false // removed meanwhile
    if (composerResets() !== resetsAtStart) {
      aborts.delete(key)
      return false // signed out meanwhile: nothing goes up
    }
    patch({ file, name: file.name, preparing: false })
  }
  const storage = uploadStorage(client, threadId)
  const savedKey = fileKey(threadId, key)
  let local = saved
  try {
    if (storage) {
      const chips = ownValue(useComposerStore.getState().chips, threadId) ?? []
      const other = chips.reduce((n, c) => n + (c.local?.file.size ?? 0), 0)
      // The picked file stays saved if the smaller photo in its place can not be.
      if (local?.file !== file)
        local = (await keepFile(storage, savedKey, file, other, ctl.signal).catch(() => undefined)) ?? local
      if (ctl.signal.aborted) return false
      const state = client.store.getState()
      if (state.connection !== 'online' || !state.devicePinned) {
        if (!local) {
          patch({ state: 'error', note: NO_ROOM })
          return false
        }
        patch({ state: 'ready', local })
        return true
      }
    }
    const ref = await uploadWithStallLimit(client, file, {
      name: file.name,
      ...(local?.file === file ? { uploadId: local.ref.media_id, expectedHash: local.ref.sha256 } : {}),
      signal: ctl.signal,
      onProgress: (f) => patch({ progress: f }),
    })
    if (ctl.signal.aborted) return false
    patch({ state: 'ready', ref, progress: 1 })
    return true
  } catch (e) {
    if (local && !ctl.signal.aborted && interrupted(e)) {
      patch({ state: 'ready', local })
      return true
    }
    if (e instanceof UploadStalledError) {
      patch({ state: 'error', note: STALL_NOTE })
      return false
    }
    if (ctl.signal.aborted) return false // cancelled: the chip is already gone
    const note = uploadFailureNote(e, hostFrom(client.store.getState().presence.features))
    patch({ state: 'error', ...(note ? { note } : {}) })
    return false
  } finally {
    const kept = ownValue(useComposerStore.getState().chips, threadId)?.some((x) => x.key === key && x.local)
    if (local && (!kept || fromText !== undefined)) void storage?.del('drafts', savedKey).catch(() => {})
    aborts.delete(key)
  }
}

/** Removes a chip; an upload still in flight is cancelled. */
export function removeChip(threadId: string, key: string): void {
  stopUpload(key)
  useComposerStore.getState().setChips(threadId, (c) => c.filter((x) => x.key !== key))
}

/**
 * Puts another file in a chip's place (a picture the owner drew on) and uploads it. The old file's upload is stopped, and the chip
 * gets a new key, so nothing that upload still reports can land on the new file. Its marks are in
 * the new file now, so they go. Nothing happens if the chip is already gone.
 */
export async function replaceChipFile(client: TalosClient, threadId: string, key: string, file: File): Promise<void> {
  const { chips, setChips } = useComposerStore.getState()
  if (!ownValue(chips, threadId)?.some((c) => c.key === key)) return
  stopUpload(key)
  void client.attachmentStorage?.del('drafts', fileKey(threadId, key)).catch(() => {})
  const next = newChipKey(file.name)
  setChips(threadId, (cur) => cur.map((c) => (c.key === key ? { ...c, key: next, drawing: undefined } : c)))
  await uploadChip(client, threadId, file, next)
}
