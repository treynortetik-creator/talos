// What happens after a connection: `ready`, catch-up batches (the lastSeq logic), the reset, and history pages.
// Handlers of the frame switch in socket-dispatch.ts, which dispatches to them. Each reads the closure through ctx.
import { cardExpiryMs, type FrameOf, hostOf, ownValue, parseFrame } from '@talos-app/protocol'
import { useLiveReply } from '../features/threads/liveReply.ts'
import { cardSeqOf, cardsAfterReset, guessExpired, withCardSeq } from './cardCache.ts'
import { placePage, placeSeqOf } from './historyPlace.ts'
import { rememberHost } from './hostWords.ts'
import { firstFrameMs, lastUsedAtReset } from './lastUsed.ts'
import type { FrameContext } from './socket-frames-context.ts'
import { mergeHistory } from './socket-state.ts'
import { unknownOfFrame } from './unknownFrames.ts'
import { quietUnread, withoutDeleted } from './unreadUpdate.ts'

/** The most ids a `ready` list carries; a full one may have left some out. */
const READY_LIST_MAX = 200

export function requestReplay(ctx: FrameContext) {
  ctx.send({ type: 'catchup.request', since_seq: 0 })
  ctx.awaitCatchup(true)
}

export function onReady(ctx: FrameContext, frame: FrameOf<'ready'>): void {
  rememberHost(hostOf(frame.presence.features)) // presence frames come only on a change: the host is learned here too
  const { store, set, now, lostIds, waitingIds, patchMessage } = ctx
  // A new connection (or a device just pinned) starts its catch-up over: a seq held on the last one was never counted,
  // so the relay sends that frame again.
  ctx.dropHeldSeq()
  useLiveReply.getState().clear() // a reply written on the last connection may have finished while this one was away
  const s = store.getState()
  // A hello at zero gets no replay. A recovered mirror, unlike a new device, still needs one.
  const replay = s.lastSeq === 0 && s.catchingUp === true && frame.server_seq > 0
  ctx.listed.threads = frame.agent_config ? (frame.threads ?? frame.agent_config.threads) : null
  // `expires_at` is the relay's and the Mac's time: judged on the relay's clock (the offset this `ready` just taught).
  const relayNow = now() + (s.clockOffset ?? 0)
  const open = frame.open_cards ?? []
  const openIds = new Set(open.map((c) => c.id))
  // A cached card still pending here but not open now was decided or expired while this device was away. It is kept,
  // not dropped: the catch-up `card.update` that follows only changes a card that is held (the create is at or below
  // `last_seq` and is not replayed), so dropping it left the card missing from the timeline for good. It is shown as
  // expired only once its own time has passed. Absence from `open_cards` alone does not mean expired. A queued
  // decision may be in catch-up, or on an older relay the Mac may still owe its first update.
  const cards = [
    ...s.cards.map((c) =>
      c.state === 'pending' && !openIds.has(c.id) && cardExpiryMs(c) <= relayNow ? guessExpired(c) : c,
    ),
    ...open.filter((c) => !s.cards.some((x) => x.id === c.id)),
  ].map((c) => {
    const o = open.find((x) => x.id === c.id)
    return o ? withCardSeq(o, cardSeqOf(c)) : c // the relay's copy names no seq: keep the one noted here
  })
  set((st) => ({
    nextMessages: {},
    presence: frame.presence,
    relayFeatures: frame.features ?? [],
    readySeq: (st.readySeq ?? 0) + 1,
    ...(frame.agent_config ? { config: frame.agent_config } : {}),
    ...(frame.threads ? { threads: frame.threads } : frame.agent_config ? { threads: frame.agent_config.threads } : {}),
    ...(frame.unread ? { unread: quietUnread(withoutDeleted(frame.unread, frame.agent_config ?? st.config)) } : {}),
    ...(frame.read_upto ? { readUpto: frame.read_upto } : {}),
    threadUse: frame.thread_use, // absent from an older relay: what a newer one said no longer counts
    ...(frame.statuses ? { statuses: Object.fromEntries(frame.statuses.map((x) => [x.thread_id, x])) } : {}),
    cards,
    lastSeq: Math.max(st.lastSeq, 0),
    // none here: an older relay, or a reset comes next and names it
    ...(frame.seq_run ? { seqRun: frame.seq_run } : {}),
    serverSeq: frame.server_seq,
    catchingUp: replay || (st.lastSeq > 0 && st.lastSeq !== frame.server_seq),
  }))
  if (replay) {
    ctx.holdSeq(true)
    if (s.devicePinned) requestReplay(ctx)
  } else ctx.awaitCatchup(store.getState().catchingUp === true)
  // The relay's own list of what waits for a pairing. A row it no longer names was settled while this device was away: it reads as
  // sent again, and the stored receipt in the catch-up says what became of it.
  const waits = new Set(frame.waiting ?? [])
  const settled = (id: string) => !waits.has(id) && waits.size < READY_LIST_MAX
  for (const id of waitingIds) if (settled(id)) waitingIds.delete(id)
  for (const m of Object.values(store.getState().messages).flat())
    if (m.receipt === 'waiting' && settled(m.id)) patchMessage(m.id, (x) => ({ ...x, receipt: 'sent' as const }))
  for (const id of waits) {
    waitingIds.add(id)
    patchMessage(id, (m) => ({ ...m, receipt: 'waiting' as const }))
  }
  // Messages the relay gave up on while this device was away (D38). Remembered by id too, because the row itself may
  // only arrive later in a catch-up and must not come back as "Sent".
  for (const id of frame.not_delivered ?? []) {
    lostIds.add(id)
    waitingIds.delete(id)
    patchMessage(id, (m) => ({ ...m, receipt: 'not_delivered' as const }))
  }
}

export function onCatchupBatch(ctx: FrameContext, frame: FrameOf<'catchup.batch'>): void {
  const { set, dispatch, send, isRecord, applyStoredOwnerFrame, noteUnknown } = ctx
  // One commit for the whole page: store subscribers (the timeline) repaint once, not once per replayed frame.
  ctx.batch(() => {
    // The first page after a reset starts at the oldest frame the relay still has.
    if (frame.frames.length > 0 && ctx.store.getState().missedBefore === null)
      set((s) => ({ missedBefore: firstFrameMs(frame.frames, ctx.now() + (s.clockOffset ?? 0)) }))
    for (const raw of frame.frames) {
      const p = parseFrame(raw, { direction: 'relay_to_app' })
      if (p.ok) dispatch(p.frame, true)
      else if (isRecord(raw) && raw.type === 'message') applyStoredOwnerFrame(raw)
      else noteUnknown(unknownOfFrame(raw))
    }
    // The page itself is contiguous with what came before it, so it always counts. Anything else waits for the last page.
    set((s) => ({ lastSeq: Math.max(s.lastSeq, frame.to_seq), catchingUp: frame.more }))
    ctx.holdSeq(frame.more)
    if (!frame.more) ctx.awaitCatchup(false)
  })
  if (frame.more) {
    send({ type: 'catchup.request', since_seq: frame.to_seq })
    ctx.awaitCatchup(true)
  }
}

export function onCatchupReset(ctx: FrameContext, frame: FrameOf<'catchup.reset'>): void {
  const { set } = ctx
  ctx.bumpResetGen() // a history page asked for before this was cut from a window that no longer exists
  set((s) => {
    const messages = Object.fromEntries(
      Object.entries(s.messages).map(([t, list]) => [
        t,
        // A row the relay gave up on (D38) is the only copy of the owner's text once the buffer dropped it: it stays.
        list.filter((m) => (placeSeqOf(m) ?? frame.min_seq) >= frame.min_seq || m.receipt === 'not_delivered'),
      ]),
    )
    return {
      messages,
      lastUsed: lastUsedAtReset(s),
      missedBefore: null,
      cards: cardsAfterReset(s.cards, frame.min_seq, { messages, inbox: s.inbox }, ctx.now()),
      // Exactly the relay's floor, also when that is BELOW what this device holds (a restored relay: the device is ahead). A
      // higher lastSeq would make the next hello ask from there once the relay passes it, skipping the rows in between.
      // A device behind the floor gets the same value as before.
      lastSeq: frame.min_seq - 1,
      ...(frame.seq_run ? { seqRun: frame.seq_run } : {}),
      catchingUp: true,
    }
  })
  // Until the replay has ended. A link that drops first leaves this device at zero, and only `catchingUp` tells it from a new one.
  ctx.awaitCatchup(true)
}

export function onCatchupSummary(ctx: FrameContext, frame: FrameOf<'catchup.summary'>): void {
  const { set } = ctx
  set(() => ({
    catchup: {
      since_seq: frame.since_seq,
      threads: frame.threads,
      open_cards: frame.open_cards,
      ...(frame.overnight ? { overnight: frame.overnight } : {}),
    },
  }))
}

export function onHistoryPage(ctx: FrameContext, frame: FrameOf<'history.page'>): void {
  const { historyGen, historyAsked, contextRequests, latestRequests, historyWaiters } = ctx
  const resetGen = ctx.getResetGen()
  const gen = historyGen.get(frame.request_id)
  historyGen.delete(frame.request_id)
  // Only a page this client asked for, for the thread it asked about. The page itself is not signed (the request is),
  // so the relay could push a page nobody requested: it is dropped here, and rows from another thread are never merged.
  const asked = historyAsked.get(frame.request_id)
  if (asked === undefined || asked !== frame.thread_id) return
  // Dropped, not merged: beside rows from after the wipe it would leave a hole nobody asks for again.
  const stale = gen !== undefined && gen !== resetGen
  if (!contextRequests.has(frame.request_id) && !stale) {
    ctx.batch(() => {
      const page = placePage(frame.messages.filter((x) => x.thread_id === asked))
      if (page.length)
        ctx.set((s) => ({
          messages: { ...s.messages, [asked]: mergeHistory(ownValue(s.messages, asked) ?? [], page) },
        }))
      // A page with no `before_seq` is the thread's newest. On a device that has never caught up (`lastSeq` 0) the
      // relay sends no catch-up on the next hello (relay hub-app-conn appHello: only when last_seq > 0), so what this page
      // holds is where the device now stands. Only a request made at lastSeq 0 is in `latestRequests`, and it counts only
      // while lastSeq is still 0: one that moved meanwhile (a live frame, a catch-up page, a reset) means this device has a
      // place of its own, and the top of ONE thread's page would jump over the other threads' rows below it. That also
      // covers a catch-up that is pending or open (its first batch moves lastSeq off 0 or the hold is open).
      if (latestRequests.delete(frame.request_id) && ctx.store.getState().lastSeq === 0) {
        const top = frame.messages.reduce((n, m) => Math.max(n, m.seq ?? 0), 0)
        ctx.advanceSeq(top)
      }
    })
  }
  historyWaiters.get(frame.request_id)?.(frame)
}
