// Ported from t3code apps/server/src/orchestration-v2/ThreadStream.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (decideThreadResume and its bounds: a bounded replay, or one snapshot of now.)
//
// A device that was away for days used to pull every missed frame before it showed the newest one. Past the bounds below it
// gets one `catchup.snapshot` instead: the newest rows of each thread that moved, the cards that changed, the delivery marks
// and the app views that ended. It scrolls back for the rest, a page at a time, like any older history.
//
// The device's `last_seq` jumps over everything the snapshot leaves out, and nothing asks for it again. So whatever can change
// something the device still holds is REQUIRED: when it does not all fit, there is no snapshot and the relay pages as before.
// Only older rows, which the device can scroll back to, and settled cards it never saw are cut to size.
import { type CardT, type FrameOf, MAX_FRAME_BYTES, type MessageT } from '@talos-app/protocol'
import { CATCHUP_PAGE } from './hub-types.ts'
import type { Store, StoredFrame } from './store.ts'

export const CATCHUP_MAX_REPLAY_EVENTS = 300
export const CATCHUP_MAX_REPLAY_BYTES = 1_048_576

/** Replays a short gap; replaces a long or heavy one with a single snapshot. */
export function decideCatchup(input: { replayEvents: number; replayBytes: number }): 'replay' | 'snapshot' {
  return input.replayEvents > CATCHUP_MAX_REPLAY_EVENTS || input.replayBytes > CATCHUP_MAX_REPLAY_BYTES
    ? 'snapshot'
    : 'replay'
}

/** One past both limits is enough to decide on a snapshot, a summary and whether another page follows. */
export function replaySize(store: Store, since: number): { replayEvents: number; replayBytes: number } {
  const r = store.db
    .prepare(
      `select count(*) n, coalesce(sum(bytes), 0) b from (
         select length(body) bytes from core_events where seq > ? and audience in ('app', 'both') limit ?
       )`,
    )
    .get(since, Math.max(CATCHUP_MAX_REPLAY_EVENTS, CATCHUP_PAGE) + 1) as { n: number; b: number }
  return { replayEvents: r.n, replayBytes: r.b }
}

type Snapshot = FrameOf<'catchup.snapshot'>
type EventMessage = (f: StoredFrame) => MessageT | null

/** The newest rows sent per thread, and in all: enough to fill a screen, the rest is scrolled back to. */
const ROWS_PER_THREAD = 20
const MAX_ROWS = 200
/** Settled cards the device never saw. */
const MAX_NEW_CARDS = 100
/** The most events one snapshot opens looking for chat rows, and the most card and view changes: past either the relay pages. */
const MAX_ROW_SCAN = 5000
const MAX_CHANGES = 4000
/** Room kept for the frame's own fields. */
const OVERHEAD = 2048

const sizeOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v)) + 1

/** The threads that got a chat event after `since`, the one with the newest first. */
function movedThreads(store: Store, since: number): string[] {
  const rows = store.db
    .prepare(
      `select thread_id t from core_events
       where seq > ? and thread_id is not null and type in ('message', 'voice_note', 'reply', 'message.stored', 'card.create')
       group by thread_id order by max(seq) desc`,
    )
    .all(since) as Array<{ t: string }>
  return rows.map((r) => r.t)
}

/**
 * The newest rows of a thread, newest first, reading past events that make none (a permission card, a card still waiting).
 * Empty when nothing after `since` makes a row: what the device holds of that thread is complete. Null when the scan ran out
 * before it found one.
 */
function newestRows(
  store: Store,
  thread: string,
  since: number,
  scan: { left: number },
  eventMessage: EventMessage,
): MessageT[] | null {
  const rows: MessageT[] = []
  for (let cursor: number | null = null; ; ) {
    const events = store.threadEvents(thread, cursor, ROWS_PER_THREAD)
    scan.left -= events.length
    for (const f of events) {
      if (rows.length === 0 && f.relay.seq <= since) return []
      const m = eventMessage(f)
      if (m) rows.push(m)
      if (rows.length === ROWS_PER_THREAD) return rows
    }
    if (events.length < ROWS_PER_THREAD) return rows
    if (scan.left <= 0) return rows.length > 0 ? rows : null
    cursor = (events[events.length - 1] as StoredFrame).relay.seq
  }
}

/** The app-visible frames of these types after `since`, oldest first, or null when there are too many to open at once. */
function changesAfter(store: Store, since: number, types: readonly string[]): Array<Record<string, unknown>> | null {
  const seqs = store.db
    .prepare(
      'select seq from core_events where seq > ? and type in (select value from json_each(?)) order by seq limit ?',
    )
    .all(since, JSON.stringify(types), MAX_CHANGES + 1) as Array<{ seq: number }>
  if (seqs.length > MAX_CHANGES) return null
  return seqs.flatMap(({ seq }) => store.getEventBySeq(seq) ?? [])
}

/**
 * Cards made or changed after `since` that are settled now, newest change first. `held` were made at or before `since`, so the
 * device may show them as waiting; `fresh` it never saw.
 */
function settledCards(store: Store, since: number): { held: CardT[]; fresh: CardT[] } | null {
  const frames = changesAfter(store, since, ['card.create', 'card.update', 'card.resolve'])
  if (!frames) return null
  const seen = new Map<CardT['id'], { fresh: boolean; reason?: string }>()
  for (const f of frames) {
    const id = f.type === 'card.create' ? (f.card as CardT).id : (f.card_id as CardT['id'])
    const now = seen.get(id) ?? { fresh: f.type === 'card.create' }
    // The stored card keeps no reason, so it comes from the updates: the newest one that names a real reason. A bare `expired`
    // after it (a late tap, the relay's own clock) does not wipe it, and one that only explains the card says nothing of its end.
    if (f.type === 'card.update' && !(f.explain && !f.resolution && !f.result)) {
      if (f.state !== 'expired') delete now.reason
      else if (typeof f.reason === 'string' && f.reason !== 'expired') now.reason = f.reason
    }
    seen.delete(id) // back in at the end: the map is in the order of the newest change
    seen.set(id, now)
  }
  const out = { held: [] as CardT[], fresh: [] as CardT[] }
  for (const [id, { fresh, reason }] of [...seen].reverse()) {
    const card = store.getCard(id)
    if (!card || card.state === 'pending') continue
    const ended = card.state === 'expired' ? reason : undefined
    out[fresh ? 'fresh' : 'held'].push({
      ...card,
      ...(ended ? { reason: ended } : {}),
      ...(ended === 'superseded' ? { state: 'superseded' as const } : {}),
    })
  }
  return out
}

/** Marks that moved since the row at `since` was stored, for messages the device may hold (one sent later comes with its mark). */
function movedReceipts(store: Store, since: number): Snapshot['receipts'] {
  const at = store.db
    .prepare('select created_at t from core_events where seq <= ? order by seq desc limit 1')
    .get(since)
  const rows = store.db
    .prepare('select message_id id from core_message_meta where receipt is not null and updated_at >= ?')
    .all((at as { t: number } | undefined)?.t ?? 0) as Array<{ id: MessageT['id'] }>
  return rows.flatMap(({ id }) => {
    if ((store.seen(`cm:${id}`) ?? 0) > since) return []
    const { receipt } = store.getMeta(id)
    // `waiting` is in `ready`, whole
    return receipt && receipt !== 'waiting' ? [{ message_id: id, state: receipt }] : []
  })
}

/** How each app view that ended after `since` ended: `app.update` is the only place that says so. */
function endedViews(store: Store, since: number): Snapshot['app_states'] | null {
  const frames = changesAfter(store, since, ['app.update'])
  if (!frames) return null
  const last = new Map<string, Snapshot['app_states'][number]>()
  for (const f of frames as unknown as Array<FrameOf<'app.update'>>)
    last.set(f.view_id, { view_id: f.view_id, state: f.state, ...(f.reason ? { reason: f.reason } : {}) })
  return [...last.values()]
}

function snapshotRows(store: Store, since: number, eventMessage: EventMessage) {
  const settled = settledCards(store, since)
  const appStates = endedViews(store, since)
  if (!settled || !appStates) return null

  const scan = { left: MAX_ROW_SCAN, bytes: MAX_FRAME_BYTES - OVERHEAD }
  const threads: string[] = []
  const rows: MessageT[][] = []
  for (const t of movedThreads(store, since)) {
    const found = newestRows(store, t, since, scan, eventMessage)
    if (!found) return null
    if (found.length === 0) continue
    // Every changed thread needs its newest row. If those alone overflow, page before looking up receipts.
    scan.bytes -= sizeOf(found[0])
    if (scan.bytes < 0) return null
    threads.push(t)
    rows.push(found)
  }
  return { threads, rows, settled, appStates }
}

/** Null: what the device must hear does not fit in one frame (or is too much to look through), so it is paged instead. */
export function buildCatchupSnapshot(
  store: Store,
  since: number,
  eventMessage: EventMessage,
): Omit<Snapshot, 'v' | 'id' | 'ts' | 'type' | 'relay'> | null {
  const recent = store.steps.time('reading recent messages', () => snapshotRows(store, since, eventMessage))
  if (!recent) return null
  const { threads, rows, settled, appStates } = recent
  // Required: a thread named without a row would be emptied on the device.
  const taken = rows.map((r) => [r[0] as MessageT])
  const pending = store.allPendingCards().map((c) => c.id as CardT['id'])
  const receipts = store.steps.time('checking delivery marks', () => movedReceipts(store, since))
  const cards = settled.held
  let room = MAX_FRAME_BYTES - OVERHEAD - sizeOf([threads, taken, pending, receipts, cards, appStates])
  if (room < 0) return null

  let cardRoom = Math.floor(room / 2)
  let newCards = 0
  for (const card of settled.fresh) {
    if (newCards === MAX_NEW_CARDS) break
    const size = sizeOf(card)
    if (size > cardRoom) continue
    cardRoom -= size
    room -= size
    newCards += 1
    cards.push(card)
  }

  let count = taken.length
  for (const [i, from] of rows.entries()) {
    const into = taken[i] as MessageT[]
    for (const m of from.slice(1)) {
      const size = sizeOf(m)
      if (count >= MAX_ROWS || size > room) break // stops here: a row left out in the middle would be a hole nobody asks for
      room -= size
      count += 1
      into.push(m)
    }
  }
  return {
    to_seq: store.maxSeq(),
    threads,
    messages: taken.flatMap((m) => m.reverse()),
    cards,
    pending,
    receipts,
    app_states: appStates,
  }
}
