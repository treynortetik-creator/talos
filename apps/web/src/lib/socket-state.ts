// Shared state helpers for the socket client: the persisted render cache (snapshot and its debounced save), and the small store writers every other part uses.

import { type AgentConfigT, type CardT, type MessageT, newId, ownValue, ThreadUse } from '@talos-app/protocol'
import { openThreads } from '../features/threads/liveReply.ts'
import { cardSeqOf, cardsToSave, withCardSeq } from './cardCache.ts'
import { type ClientState, TalosClientError } from './client.ts'
import { byPlace, placeOnly, placeSeqOf } from './historyPlace.ts'
import { isoMs } from './lastUsed.ts'
import { SNAPSHOT, UNREAD_SEQ_THREADS, UNREAD_SEQS_PER_THREAD } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import type { OutboxEntry } from './socket-types.ts'
import { newestRows, readThrough } from './threadWindow.ts'
import { isRecord, isUpdateNote } from './unknownFrames.ts'
import { deletedIds, isDeletedThread, quietUnread } from './unreadUpdate.ts'

/** The first change after a quiet spell is saved after this long. */
const SAVE_DEBOUNCE_MS = 250
/**
 * While changes keep coming, the cache is written at most this often: each write is every chat again, megabytes of it. What a crash loses
 * comes back from the server, an unsent message has its own store, and hiding or closing the page saves at once.
 */
const SAVE_STEADY_MS = 60_000

/** What every saved thread keeps: enough to read it with no connection. Under SHORT_THREAD_ROWS, so with one it asks for more by itself. */
const PREVIEW_ROWS = 30

/** Five full threads across the device, the open and the default one first, and a preview of every other. Unread and local rows stay. */
export function cachedMessages(s: Partial<ClientState>, limit: number): ClientState['messages'] {
  const open = new Set(openThreads())
  const priority = (id: string) => (open.has(id) ? 2 : id === s.config?.default_thread ? 1 : 0)
  const lists = Object.entries(s.messages ?? {})
  lists.sort(([a, x], [b, y]) => priority(b) - priority(a) || isoMs(y.at(-1)?.created_at) - isoMs(x.at(-1)?.created_at))
  let left = 5 * limit
  return Object.fromEntries(
    lists.map(([id, rows]) => {
      const kept = newestRows(rows, Math.min(limit, Math.max(PREVIEW_ROWS, left)), readThrough(s, id))
      left -= kept.length
      return [id, kept]
    }),
  )
}

/**
 * The parts of a saved render cache this build takes back, each only when it has the shape the screens read it with: a
 * list where a list is mapped over, a keyed object where one is looked up. A cache from another build, or a damaged one,
 * loses the part that is wrong and keeps the rest; the next `ready` and catch-up fill it in again.
 */
export function pickSnapshot(snap: Partial<ClientState>): Partial<ClientState> {
  const out: Partial<ClientState> = {}
  if (!isRecord(snap)) return out
  // fromEntries defines own keys, so a thread id such as `__proto__` in the cache cannot reach the prototype.
  if (isRecord(snap.messages))
    out.messages = Object.fromEntries(
      Object.entries(snap.messages)
        .filter(([, rows]) => Array.isArray(rows))
        // an update note is about the build that wrote it, not this one (unknownFrames.ts)
        .map(([t, rows]) => [t, (rows as MessageT[]).filter((m) => isRecord(m) && !isUpdateNote(m))]),
    ) as ClientState['messages']
  if (Array.isArray(snap.threads)) out.threads = snap.threads
  if (isRecord(snap.config)) out.config = snap.config as AgentConfigT
  if (Array.isArray(snap.cards)) out.cards = snap.cards
  if (Array.isArray(snap.inbox)) out.inbox = snap.inbox
  if (isRecord(snap.unread))
    out.unread = quietUnread(
      Object.fromEntries(
        Object.entries(snap.unread).filter(([, n]) => Number.isInteger(n) && (n as number) >= 0),
      ) as ClientState['unread'],
    )
  // A read made before this page's first `ready` is checked against these (socket-inbox.ts `readsOnReady`).
  if (isRecord(snap.readUpto))
    out.readUpto = Object.fromEntries(
      Object.entries(snap.readUpto).filter(([, n]) => Number.isInteger(n) && (n as number) >= 0),
    ) as Record<string, number>
  if (isRecord(snap.lastUsed))
    out.lastUsed = Object.fromEntries(Object.entries(snap.lastUsed).filter(([, at]) => Number.isFinite(at))) as Record<
      string,
      number
    >
  const use = ThreadUse.safeParse(snap.threadUse)
  if (use.success) out.threadUse = use.data
  if (snap.missedBefore === null || Number.isFinite(snap.missedBefore))
    out.missedBefore = snap.missedBefore as number | null
  if (isRecord(snap.statuses)) out.statuses = snap.statuses
  if (isRecord(snap.appStates)) out.appStates = snap.appStates
  if (typeof snap.lastSeq === 'number') out.lastSeq = snap.lastSeq
  if (typeof snap.seqRun === 'string') out.seqRun = snap.seqRun
  if (snap.catchingUp === true) out.catchingUp = true // the saved counts include rows the saved messages do not
  return out
}

const localOnly = (m: MessageT) =>
  m.receipt === 'not_delivered' ||
  (placeSeqOf(m) === undefined && !m.receipt && (m.author === 'owner' || m.author === 'system'))

export function mergeSnapshot(saved: unknown, mirror: Partial<ClientState>): Partial<ClientState> {
  const old = pickSnapshot(saved as Partial<ClientState>)
  const local = pickSnapshot(mirror)
  if (!saved) return { ...local, lastSeq: 0, catchingUp: true }
  const messages = { ...old.messages, ...local.messages }
  for (const [thread, rows] of Object.entries(old.messages ?? {})) {
    const history = new Map(rows.filter((m) => !localOnly(m)).map((m) => [m.id, m]))
    for (const m of ownValue(local.messages, thread) ?? []) {
      const seq = history.get(m.id)?.seq
      history.set(m.id, seq === undefined ? m : { ...m, seq })
    }
    messages[thread] = [...history.values()].sort(byPlace)
  }
  // Only the full snapshot knows how far its history goes.
  const { unread, readUpto, lastUsed } = local
  return { ...old, messages, unread, readUpto, lastUsed, lastSeq: old.lastSeq ?? 0, catchingUp: true }
}

function mergeMessage(old: MessageT, m: MessageT): MessageT {
  return { ...old, ...m, ...(!m.receipt && old.receipt ? { receipt: old.receipt } : {}) }
}

/** The newest change while the owner's message waited: new words, or undefined when it was withdrawn. */
function changedMessage(m: MessageT, row: MessageT | undefined): MessageT | undefined {
  if (m.author !== 'owner' || !row?.waiting_change) return m
  const { text } = row.waiting_change
  if (text === undefined) return undefined
  return m.text === text && m.edited_at === row.created_at ? m : { ...m, text, edited_at: row.created_at }
}

function afterWaitingChange(m: MessageT, rows: readonly MessageT[]): MessageT | undefined {
  if (m.author !== 'owner') return m
  const row = rows.findLast((x) => x.author === 'system' && x.waiting_change?.message_id === m.id)
  return changedMessage(m, row)
}

/** Merge a whole page before ordering it. Either side can hold the newest edit or withdrawal of a row on the other. */
export function mergeHistory(held: MessageT[], page: MessageT[]): MessageT[] {
  const byId = new Map(held.map((m) => [m.id, m]))
  for (const m of page) {
    const old = byId.get(m.id)
    byId.set(m.id, old ? mergeMessage(old, m) : m)
  }
  const rows = [...byId.values()].sort(byPlace)
  const changes = new Map<string, MessageT>()
  for (const m of rows) if (m.author === 'system' && m.waiting_change) changes.set(m.waiting_change.message_id, m)
  return changes.size ? rows.flatMap((m) => changedMessage(m, changes.get(m.id)) ?? []) : rows
}

export function createSocketState(c: SocketCtx) {
  const { cacheLimit, listeners, meta, set, setMeta, storage, store } = c

  // ---- persistence of the render cache ------------------------------------------------------------------------
  // The slices the last write saw, and when it ran: a store change that touched none of them (a connection tick, a typing
  // indicator) writes nothing, and a busy stream writes at most once per SAVE_STEADY_MS (the newest state wins).
  let lastWritten: ReadonlyArray<unknown> | null = null
  let lastWriteAt = 0
  const persistedSlices = (s: ClientState): ReadonlyArray<unknown> => [
    s.messages,
    s.threads,
    s.config,
    s.cards,
    s.inbox,
    s.unread,
    s.readUpto,
    s.lastUsed,
    s.threadUse,
    s.missedBefore,
    s.catchingUp,
    // these three alone are no reason to write: the server sends them anew at every connect
    s.statuses,
    s.appStates,
    s.lastSeq,
  ]
  const REASONS = 11
  const nothingNew = (now: ReadonlyArray<unknown>) => !!lastWritten?.slice(0, REASONS).every((v, i) => v === now[i])
  /** Settles when the write has landed; rejects when it could not (a timer's write ignores that). */
  const writeSnapshot = async (sync = false, always = sync): Promise<void> => {
    const s = store.getState()
    const slices = persistedSlices(s)
    if (!always && nothingNew(slices)) return
    lastWritten = slices
    lastWriteAt = Date.now()
    const messages = cachedMessages(s, cacheLimit)
    const local = { unread: s.unread, readUpto: s.readUpto, lastUsed: s.lastUsed, missedBefore: s.missedBefore }
    const body = {
      ...local,
      messages,
      threads: s.threads,
      config: s.config,
      cards: cardsToSave(s.cards, { messages, inbox: s.inbox }, Date.now(), cacheLimit),
      inbox: s.inbox,
      threadUse: s.threadUse,
      statuses: s.statuses,
      appStates: s.appStates,
      lastSeq: s.lastSeq,
      seqRun: s.seqRun,
      catchingUp: s.catchingUp,
    }
    if (!sync || !storage.putSync) return storage.put('cache', SNAPSHOT, body)
    // History can fill localStorage. Until the Mac takes a message, the relay can still discard its text.
    const kept = Object.entries(messages).flatMap(([t, rows]) => {
      const here = rows.filter(
        (m) => localOnly(m) || (m.author === 'owner' && (m.receipt === 'sent' || m.receipt === 'waiting')),
      )
      return here.length ? [[t, here.map(placeOnly)]] : []
    })
    storage.putSync('cache', SNAPSHOT, body, {
      ...local,
      partial: true,
      messages: Object.fromEntries(kept),
      lastSeq: 0,
      catchingUp: s.lastSeq > 0 || s.catchingUp,
    })
  }
  const scheduleSave = () => {
    // The store outlives close(): a state change after a sign-out or a 401 wipe must not write the chats back.
    if (c.closed || c.saveTimer) return
    if (nothingNew(persistedSlices(store.getState()))) return // no timer at all
    // Quiet for a while: save soon (250 ms). Right after a write: wait until SAVE_STEADY_MS after it.
    const wait = Math.max(SAVE_DEBOUNCE_MS, lastWriteAt + SAVE_STEADY_MS - Date.now())
    c.saveTimer = setTimeout(() => {
      c.saveTimer = null
      if (c.closed) return
      writeSnapshot().catch(() => {})
    }, wait)
  }
  /**
   * Write a pending snapshot now. The 250 ms timer is a debounce, not a promise: a reload, tab close or swipe-away inside
   * that window would lose the last change (a new row never saved, a Delete that the old snapshot then brings back).
   * Storage is IndexedDB, which has no synchronous write and drops requests issued while the page unloads (seen on a
   * Chromium reload), so `putSync` also leaves a localStorage copy that the next page's first read picks up.
   */
  const flushSave = () => {
    if (c.closed) return
    if (!c.saveTimer) {
      // no write is due, but the last status labels go along: an offline start shows them
      const now = persistedSlices(store.getState())
      if (!lastWritten || lastWritten.every((v, i) => v === now[i])) return
    } else clearTimeout(c.saveTimer)
    c.saveTimer = null
    writeSnapshot(true).catch(() => {})
  }
  /** Saves the cache now, for a caller that lets go of the only other copy of something in it. Rejects when it was not saved. */
  const saveCacheNow = async () => {
    if (c.closed) throw new TalosClientError('internal', 'Closed') // after a sign-out nothing may be written back
    await writeSnapshot(false, true)
  }
  const onPageHide = () => flushSave()
  const onHiddenFlush = () => {
    if (document.visibilityState === 'hidden') flushSave()
  }
  store.subscribe((s, prev) => {
    // The comparison alone would otherwise keep the discarded pages alive until the next write.
    if (s.windowCuts !== prev.windowCuts) lastWritten = null
    scheduleSave()
  })

  // Told of every config, one with nothing deleted too: an id that is a thread again must keep its drafts.
  let draftsFor: AgentConfigT | null = null
  store.subscribe(({ config }) => {
    if (config === draftsFor) return
    draftsFor = config
    storage.forgetDrafts?.(deletedIds(config)).catch(() => {}) // tried again with the next config, or at the next start
  })

  // ---- state helpers -------------------------------------------------------------------------------------------
  const emit = (type: string, frame: Record<string, unknown>, meta?: { catchup?: boolean }) => {
    for (const l of listeners.get(type) ?? []) (l as (f: unknown, m?: { catchup?: boolean }) => void)(frame, meta)
  }
  /** A thread's rows. Own keys only: `constructor` or `__proto__` as a thread id must not find an inherited value. */
  const rowsOf = (messages: Record<string, MessageT[]>, threadId: string): MessageT[] =>
    Object.hasOwn(messages, threadId) ? (messages[threadId] as MessageT[]) : []
  const upsertMessage = (row: MessageT) =>
    set((s) => {
      const list = rowsOf(s.messages, row.thread_id)
      const m = afterWaitingChange(row, list)
      if (!m) return {} // withdrawn: an older copy (a replay, a page) never brings it back
      const i = list.findIndex((x) => x.id === m.id)
      let next: MessageT[]
      if (i >= 0) {
        next = list.slice()
        next[i] = mergeMessage(list[i] as MessageT, m)
      } else {
        next = [...list, m]
        if (placeSeqOf(m) !== undefined) next.sort(byPlace)
      }
      const changed = m.author === 'system' ? m.waiting_change?.message_id : undefined
      if (changed) next = next.flatMap((x) => (x.id === changed ? (afterWaitingChange(x, next) ?? []) : [x]))
      return { messages: { ...s.messages, [m.thread_id]: next } }
    })
  const patchMessage = (id: string, fn: (m: MessageT) => MessageT) =>
    set((s) => {
      for (const [t, list] of Object.entries(s.messages)) {
        const i = list.findIndex((m) => m.id === id)
        if (i >= 0) {
          const next = list.slice()
          next[i] = fn(list[i] as MessageT)
          return { messages: { ...s.messages, [t]: next } }
        }
      }
      return {}
    })
  const upsertCard = (card: CardT) =>
    set((s) => {
      const i = s.cards.findIndex((c) => c.id === card.id)
      const cards = s.cards.slice()
      // a card.create stored before the relay sent its own expiry (an older relay, a catch-up from before) keeps the one
      // this device already has
      const had = i >= 0 ? (s.cards[i] as CardT).relay_expires_at : undefined
      const timed = had && !card.relay_expires_at ? { ...card, relay_expires_at: had } : card
      const next = i >= 0 && cardSeqOf(timed) === undefined ? withCardSeq(timed, cardSeqOf(s.cards[i] as CardT)) : timed
      if (i >= 0) cards[i] = next
      else cards.push(next)
      return { cards }
    })
  /** The relay stamps `frame.relay.seq`, not `message.seq`: copy it so the timeline orders and marks read by it. */
  const withSeq = (m: MessageT, frame: { relay?: { seq: number } }): MessageT =>
    m.seq === undefined && frame.relay?.seq !== undefined ? { ...m, seq: frame.relay.seq } : m
  /**
   * `lastSeq` is what the next `hello` says this device has, so it may only move over ground with no hole below it.
   * While catch-up pages are still coming, a seq from anywhere else is above the pages not fetched yet: it is held, and
   * taken when the last page lands. If the link drops first it is forgotten, and the relay sends that frame again.
   */
  const advanceSeq = (seq: number) => {
    if (c.seqHold.open) {
      if (seq > c.seqHold.held) c.seqHold.held = seq
      return
    }
    if (seq > store.getState().lastSeq) set(() => ({ lastSeq: seq }))
  }
  /** `true` when a catch-up page says more follow; `false` at the last page (the held seq counts) and at each `ready`. */
  const holdSeq = (open: boolean) => {
    if (open) {
      c.seqHold.open = true // what is already held stays held through the pages in between
      return
    }
    const held = c.seqHold.held
    c.seqHold = { open: false, held: 0 }
    advanceSeq(held)
  }
  /**
   * `true` right after catch-up was asked for, `false` once it is all here. The relay sends nothing when it has nothing
   * for this device (its newest seq can be a frame only the Mac gets), so a ping goes out behind each ask: the relay
   * answers in order, and a pong with no page before it means there is none.
   */
  const awaitCatchup = (more: boolean) => {
    if (!more && c.seqHold.open) holdSeq(false) // a pong can finish a request with no page
    // The whole id: its first characters are the time, and two asks can fall in one millisecond.
    c.catchupNonce = more ? newId('m') : null
    if ((store.getState().catchingUp === true) !== more) set(() => ({ catchingUp: more }))
    if (c.catchupNonce !== null) c.send({ type: 'ping', nonce: c.catchupNonce })
  }
  const bumpSeq = (frame: { relay?: { seq: number } }) => {
    const seq = frame.relay?.seq
    if (seq !== undefined) advanceSeq(seq)
  }
  // The rows behind a thread's unread count, by seq, for as long as this page lives. `thread.read` from another device
  // says how far it read; the rows above that are still unread, and this is how they are told apart.
  const noteUnreadSeq = (threadId: string, seq: number | undefined) => {
    // A row at or below the read mark is read already (a catch-up replays those too).
    if (seq === undefined || seq <= (ownValue(store.getState().readUpto ?? {}, threadId) ?? 0)) return
    let seqs = c.unreadSeqs.get(threadId)
    if (!seqs) {
      if (c.unreadSeqs.size >= UNREAD_SEQ_THREADS) return
      seqs = new Set()
      c.unreadSeqs.set(threadId, seqs)
    }
    seqs.add(seq)
    if (seqs.size > UNREAD_SEQS_PER_THREAD) seqs.delete(Math.min(...seqs))
  }
  const forgetUnreadSeqs = (threadId: string, upTo: number): number => {
    const seqs = c.unreadSeqs.get(threadId)
    if (!seqs) return 0
    for (const seq of seqs) if (seq <= upTo) seqs.delete(seq)
    if (seqs.size === 0) c.unreadSeqs.delete(threadId)
    return seqs.size
  }
  const bumpUnread = (threadId: string, seq?: number) => {
    if (isDeletedThread(store.getState().config, threadId)) return // the relay does not count it either (store.ts appendEvent)
    noteUnreadSeq(threadId, seq)
    set((s) => ({ unread: { ...s.unread, [threadId]: (ownValue(s.unread, threadId) ?? 0) + 1 } }))
  }
  const refreshQueued = () => {
    const waitingFiles = Object.fromEntries(c.outbox.flatMap((e) => (e.files ? [[e.clientMsgId, e.files]] : [])))
    for (const id of c.uploaded.keys()) if (!Object.hasOwn(waitingFiles, id)) c.uploaded.delete(id)
    if (store.getState().waitingFiles || Object.keys(waitingFiles).length) set(() => ({ waitingFiles }))
    setMeta({ queuedIds: c.outbox.map((e) => e.clientMsgId) })
  }

  /** Keeps the failure with the saved entry so a reload does not send it again. */
  const saveHeld = (clientMsgId: string, held: boolean | 'final' | 'replace') => {
    const e = c.outbox.find((x) => x.clientMsgId === clientMsgId)
    if (!e || (e.held ?? false) === held) return
    const { held: _h, ...plain } = e
    const next: OutboxEntry = held ? { ...e, held } : plain
    c.outbox = c.outbox.map((x) => (x.id === e.id ? next : x))
    void storage.put('outbox', next.id, next).catch(() => {})
  }
  const markFailed = (clientMsgId: string, kind: 'retry' | 'final' | 'replace') => {
    setMeta({ failed: { ...meta.getState().failed, [clientMsgId]: kind } })
    // The one place every failed send passes: in a deleted thread the failed row is on no screen.
    const e = c.outbox.find((x) => x.clientMsgId === clientMsgId)
    if (kind === 'retry') saveHeld(clientMsgId, true)
    else if (e?.files) saveHeld(clientMsgId, kind)
    if (e) c.tellThreadGone(e)
    refreshQueued()
  }
  const clearFailed = (clientMsgId: string) => {
    saveHeld(clientMsgId, false)
    const cur = meta.getState().failed
    if (!(clientMsgId in cur)) return
    const { [clientMsgId]: _gone, ...rest } = cur
    setMeta({ failed: rest })
  }

  c.advanceSeq = advanceSeq
  c.bumpSeq = bumpSeq
  c.holdSeq = holdSeq
  c.awaitCatchup = awaitCatchup
  c.bumpUnread = bumpUnread
  c.noteUnreadSeq = noteUnreadSeq
  c.forgetUnreadSeqs = forgetUnreadSeqs
  c.clearFailed = clearFailed
  c.emit = emit
  c.markFailed = markFailed
  c.onHiddenFlush = onHiddenFlush
  c.onPageHide = onPageHide
  c.patchMessage = patchMessage
  c.refreshQueued = refreshQueued
  c.rowsOf = rowsOf
  c.saveCacheNow = saveCacheNow
  c.upsertCard = upsertCard
  c.upsertMessage = upsertMessage
  c.withSeq = withSeq
}
