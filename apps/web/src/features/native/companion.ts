// The desktop companion's feed (DESKTOP-COMPANION-SPEC 7, feature `companion/1`). The page is the only side that holds the
// live state (cards, thread statuses, unread, the session), so it tells the Mac app in one small message, `companion_state`:
// counts and thread ids, never a name and never a word of a message. The words of a reply cross only on request
// (`companion_reply_request` -> `companion_reply`), as plain text capped at 500 characters: when the owner clicks the reply
// card, and when the companion wants the first line of a reply bubble he is about to show.
//
// The pet is off by default and this file does nothing visible by itself: it only keeps `web.companionFeed` honest in the
// Mac app. An old Mac app drops the unknown message (`NativeBridge.dropped` goes up); an old page never sends it.
import {
  COMPANION_REPLY_MAX,
  COMPANION_ROWS_MAX,
  markdownToPlain,
  ownValue,
  ThreadId,
  type ThreadStatusT,
  type WebToNativeT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import type { ClientState, TalosClient } from '../../lib/client.ts'
import type { ConnectionMeta } from '../../lib/connectionMeta.ts'
import { shownLinkAt } from '../../lib/linkShown.ts'
import type { ShellBridge } from '../../lib/native/bridge.ts'
import {
  heldReplies,
  repliesEpoch,
  subscribeCompanionReplies,
  viewingThread,
} from '../../lib/native/companionReplies.ts'
import { freshStatuses } from '../../lib/threadStatus.ts'
import { useSession } from '../auth/session.ts'
import { awaitsOwner } from '../cards/logic.ts'
import { buildHome } from '../home/groups.ts'
import { loadSnoozed, subscribeSnoozed } from '../home/snooze.ts'
import { getSessionController } from '../session/store.ts'
import { type MainWait, mainWaitOf, mainWaitThread } from '../thread-sessions/mainWait.ts'
import { getThreadSessionsController } from '../thread-sessions/store.ts'

export type CompanionFrame = Extract<WebToNativeT, { type: 'companion_state' }>
type Row = CompanionFrame['rows'][number]
type LastReply = NonNullable<CompanionFrame['last_reply']>

/** Edits are coalesced: a burst of store changes becomes one frame. `requestAnimationFrame` does not run in a hidden page. */
export const COMPANION_COALESCE_MS = 250
/** Cards expire with no store change, so the page re-counts on a timer, and always sends so the shell can tell a live page
 * from a silent one (the shell clears the feed after 90 s of silence). */
export const COMPANION_TICK_MS = 30_000

const MAX_COUNT = 99_999
const count = (n: number): number => Math.max(0, Math.min(MAX_COUNT, Math.trunc(n)))

export type CompanionInputs = {
  /** The last `workers.status` (a thread's own session waiting on the owner), as Home reads it. */
  workers?: WorkersStatusT | undefined
  state: Pick<
    ClientState,
    'connection' | 'presence' | 'config' | 'threads' | 'unread' | 'statuses' | 'cards' | 'inbox' | 'clockOffset'
  >
  /** A session is signed in (the auth store, the same gate `threads` and `badge` use). */
  signedIn: boolean
  /** The Claude Code mod says a turn is running (the signal behind `useModBusy`). */
  busy: boolean
  failed: number
  /** Main's own session waits for the owner (Home's row for it). */
  mainWait?: MainWait | undefined
  lastReply: LastReply | null
  nowMs: number
  /** The thread on screen by the page's own routing (a card page counts as its thread), or null. */
  viewing?: string | null
  /** Replies held back for the companion (`lib/native/companionReplies.ts`). */
  held?: Array<{ thread_id: string; seq: number }>
  /** The epoch of the companion's "on" the page last applied, or null. */
  repliesEpoch?: number | null
  /** The link as the screen shows it (lib/linkShown.ts grace); the real state when absent. Session waits read this, so a short drop does not flash. */
  shown?: { connection: ClientState['connection']; macOnline: boolean }
}

/** The frame signed out: zeros, no rows. A cached store must not leak counts or ids to the shell. */
function signedOutFrame(connection: CompanionFrame['link']): CompanionFrame {
  return {
    type: 'companion_state',
    link: connection,
    mac_online: false,
    busy: false,
    needs: 0,
    working: 0,
    queued: 0,
    on_call: 0,
    unread: 0,
    failed: 0,
    rows: [],
    last_reply: null,
    viewing: null,
    held: [],
    replies_epoch: null,
  }
}

/** Home as the screens build it: the shown link, card expiry on the relay's clock. */
export function companionHome(i: CompanionInputs, localSnoozed: ReadonlyMap<string, number>) {
  const s = i.state
  return buildHome(
    {
      cards: s.cards,
      threads: s.threads,
      statuses: s.statuses,
      unread: s.unread,
      inbox: s.inbox,
      workers: i.workers,
      connection: i.shown?.connection ?? s.connection,
      presence: { ...s.presence, bridge_online: i.shown?.macOnline ?? s.presence.bridge_online },
    },
    {
      nowMs: i.nowMs,
      cardNowMs: i.nowMs + (s.clockOffset ?? 0),
      localSnoozed,
      mainWait: i.mainWait,
    },
  )
}

/** Pure: the frame for a state. Row order is Home's (needs you, ready, working, queued), one row per thread, first wins. */
export function buildCompanionFrame(i: CompanionInputs): CompanionFrame {
  const s = i.state
  if (!i.signedIn) return signedOutFrame(s.connection)

  const statuses: ThreadStatusT[] = freshStatuses(s.statuses, i.nowMs)
  const cardNowMs = i.nowMs + (s.clockOffset ?? 0) // card expiry is on the relay's clock
  const mainThread = mainWaitThread(i.mainWait, s.threads, s.cards, cardNowMs)
  // Main's thread is counted under `needs` while it waits, as on Home, and nowhere else
  const inState = (state: ThreadStatusT['state']) =>
    statuses.filter((t) => t.state === state && t.thread_id !== mainThread?.id).length
  const awaiting = s.cards.filter((c) => awaitsOwner(c, cardNowMs))
  const unread = s.threads
    .filter((t) => !t.archived && t.kind !== 'system')
    .reduce((n, t) => n + Math.max(0, ownValue(s.unread, t.id) ?? 0), 0)

  // an empty snooze map: the local card snooze is screen state and must not reach the pet
  const home = companionHome(i, new Map())
  const candidates: Array<{ thread_id: string; state: Row['state'] }> = []
  const take = (state: Row['state'], groupId: 'needs_you' | 'ready' | 'working') => {
    for (const row of home.groups.find((g) => g.id === groupId)?.rows ?? []) {
      if (row.kind === 'card') candidates.push({ thread_id: row.card.thread_id, state })
      else if (row.kind === 'thread') candidates.push({ thread_id: row.thread.id, state })
    }
  }
  take('needs_you', 'needs_you')
  // A thread the agent marked `needs_you` with `set_status` (no card) shows the "Needs you" pill on its screen, and Home
  // lists it under Needs you too (the row is deduped below); it is counted here once, with the threads that hold a card.
  const cardThreads = new Set(awaiting.map((c) => c.thread_id))
  const flagged = (home.groups.find((g) => g.id === 'needs_you')?.rows ?? []).flatMap((r) =>
    r.kind === 'thread' ? [r.thread] : [],
  )
  const waiting = new Set([...cardThreads, ...flagged.map((t) => t.id)])
  if (mainThread) waiting.add(mainThread.id)
  for (const t of flagged) candidates.push({ thread_id: t.id, state: 'needs_you' })
  take('ready', 'ready')
  take('working', 'working')
  for (const row of home.upNext)
    if (row.kind === 'thread') candidates.push({ thread_id: row.thread.id, state: 'queued' })
  // `buildHome` has no on-call group; the status itself says it (no source emits it today, so this is dormant).
  for (const t of statuses) if (t.state === 'on_call') candidates.push({ thread_id: t.thread_id, state: 'on_call' })

  const seen = new Set<string>()
  const rows: Row[] = []
  for (const c of candidates) {
    // One bad id degrades one row, never the frame (the bridge would drop the whole message).
    if (seen.has(c.thread_id) || !ThreadId.safeParse(c.thread_id).success) continue
    seen.add(c.thread_id)
    rows.push(c)
    if (rows.length === COMPANION_ROWS_MAX) break
  }

  return {
    type: 'companion_state',
    link: s.connection,
    mac_online: s.presence.bridge_online,
    busy: i.busy,
    needs: count(waiting.size), // threads, not cards
    working: count(inState('working')),
    queued: count(inState('queued')),
    on_call: count(inState('on_call')),
    unread: count(unread),
    failed: count(i.failed),
    rows,
    last_reply: i.lastReply,
    viewing: i.viewing && ThreadId.safeParse(i.viewing).success ? i.viewing : null,
    held: (i.held ?? []).filter((h) => ThreadId.safeParse(h.thread_id).success).slice(-COMPANION_ROWS_MAX),
    replies_epoch: i.repliesEpoch ?? null,
  }
}

// Format and bidi controls hide text or reorder it; none of them belong in a line the shell shows. Escapes only, so
// no invisible character sits in this file's source. ZWNJ and ZWJ (U+200C, U+200D) are left out of this list on purpose:
// they are stripped by `JOINERS` below unless they sit between two visible characters, where they are real text (a ZWJ
// emoji, Persian). The rest: C0/C1 controls, zero-width and bidi marks, the Arabic letter mark, the soft hyphen, the Mongolian
// vowel separator, line/paragraph separators and bidi embeds, invisible math operators, the BOM, interlinear anchors, and the
// tag characters and supplementary variation selectors that can carry hidden text.
const HOSTILE_RANGES = [
  '\\u0000-\\u0008',
  '\\u000b-\\u001f',
  '\\u007f-\\u009f',
  '\\u00ad',
  '\\u061c',
  '\\u180e',
  '\\u200b',
  '\\u200e\\u200f',
  '\\u2028-\\u202e',
  '\\u2060-\\u206f',
  '\\ufeff',
  '\\ufff9-\\ufffb',
  '\\u{e0000}-\\u{e007f}',
  '\\u{e0100}-\\u{e01ef}',
]
const HOSTILE = new RegExp(`[${HOSTILE_RANGES.join('')}]`, 'gu')
const VISIBLE = '[\\p{L}\\p{M}\\p{N}\\p{Extended_Pictographic}\\u{1f3fb}-\\u{1f3ff}\\ufe0f]'
const JOINERS = new RegExp(`(?<!${VISIBLE})[\\u200c\\u200d]|[\\u200c\\u200d](?!${VISIBLE})`, 'gu')

/** Plain text of the newest agent message in one thread, capped. text null = nothing loaded, or the message has no text. */
export function lastReplyText(
  messages: ClientState['messages'],
  threadId: string,
): { text: string | null; truncated: boolean } {
  const list = ownValue(messages, threadId) ?? []
  let newest: (typeof list)[number] | undefined
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.author === 'agent') {
      newest = list[i]
      break
    }
  }
  const raw = newest?.text
  if (typeof raw !== 'string') return { text: null, truncated: false }
  const plain = markdownToPlain(raw).replace(HOSTILE, '').replace(JOINERS, '').trim()
  if (!plain) return { text: null, truncated: false }
  if (plain.length <= COMPANION_REPLY_MAX) return { text: plain, truncated: false }
  let cut = plain.slice(0, COMPANION_REPLY_MAX)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1) // never end on half a surrogate pair
  return { text: cut, truncated: true }
}

export type CompanionFeedHandle = {
  stop(): void
  /** Sends now if the frame changed (or always, with `force`). Tests use it; the page never needs to. */
  flush(force?: boolean): void
  /** Frames the bridge refused to send (an invalid frame returns false and logs nothing). */
  readonly dropped: number
  /** Frames the bridge took. */
  readonly sent: number
}

export function startCompanionFeed(
  client: TalosClient,
  bridge: ShellBridge,
  opts: {
    now?: () => number
    coalesceMs?: number
    tickMs?: number
    /** The page's "Needs you (N)" (the owner's snoozes counted out), on every rebuild; 0 signed out. */
    onNeedsYou?: (count: number) => void
  } = {},
): CompanionFeedHandle {
  const now = opts.now ?? Date.now
  // `client.meta` exists on the socket client only; the fake client and the iPhone shell have none, so failed is 0 there.
  const meta =
    'meta' in client
      ? (client as { meta: { getState(): ConnectionMeta; subscribe(fn: () => void): () => void } }).meta
      : null
  // The store only updates while the controller is started, and only mounted screens start it, so a hidden page on Home
  // would read false forever. The feed starts it and keeps the stop function.
  const ctl = getSessionController(client)
  const stopCtl = ctl.start()
  // the same: a thread's own session waiting on the owner arrives in `workers.status`, which only a started store hears
  const sessions = getThreadSessionsController(client)
  const stopSessions = sessions.start()

  let lastReply: LastReply | null = null
  let lastKey = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let dropped = 0
  let sent = 0

  const modBusy = (): boolean => {
    const cs = ctl.store.getState()
    return cs.modOnline && cs.state?.busy === true
  }
  let busy = modBusy()

  // when a grace period ends the frame is rebuilt then, not on the next event; the timer stops with the feed
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  let recheckMs: number | null = null
  const compute = (): CompanionFrame => {
    const st = client.store.getState()
    const at = now()
    // the grace is kept by the wall clock, shared with the screens (a test's fixed `now` would disagree with it)
    const link = shownLinkAt(client.store, Date.now())
    recheckMs = link.recheckMs
    const signedIn = useSession.getState().status === 'authed'
    if (!signedIn) lastReply = null // a reply from the last session must not outlive it
    const inputs: CompanionInputs = {
      state: st,
      shown: { connection: link.connection, macOnline: link.macOnline },
      workers: sessions.store.getState().status,
      mainWait: mainWaitOf({
        status: sessions.store.getState().status,
        connected: link.connection === 'online',
        macOnline: link.macOnline,
        now: at + (st.clockOffset ?? 0),
        host: 'mac', // the feed runs in the Mac app only, and the frame carries no words
        defaultThread: st.config?.default_thread,
      }),
      signedIn,
      busy: modBusy(),
      failed: meta ? Object.keys(meta.getState().failed).length : 0,
      lastReply,
      nowMs: at,
      viewing: viewingThread(),
      held: heldReplies(),
      repliesEpoch: repliesEpoch(),
    }
    opts.onNeedsYou?.(signedIn ? companionHome(inputs, loadSnoozed(at)).needsYouCount : 0)
    return buildCompanionFrame(inputs)
  }
  const flush = (force = false) => {
    if (stopped) return
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const frame = compute()
    if (graceTimer) clearTimeout(graceTimer)
    graceTimer = null
    if (recheckMs !== null)
      graceTimer = setTimeout(() => {
        graceTimer = null
        flush()
      }, recheckMs)
    const key = JSON.stringify(frame)
    if (!force && key === lastKey) return
    if (bridge.send(frame)) {
      lastKey = key
      sent++
    } else {
      // Not remembered: the next change or tick tries again instead of believing it was sent.
      lastKey = ''
      dropped++
    }
  }
  const schedule = () => {
    if (stopped || timer) return
    timer = setTimeout(() => {
      timer = null
      flush()
    }, opts.coalesceMs ?? COMPANION_COALESCE_MS)
  }

  // The shell clears its feed whenever `ready` says the sign-in changed (and when the page reloads), and it remembers nothing
  // else. So a sign-in change forgets what was last sent: a sign-out and sign-in inside one coalescing window would
  // otherwise compute the very frame the shell just threw away, find it unchanged, and leave the pet blind until the tick.
  let pinned = client.store.getState().devicePinned
  const onStore = () => {
    const p = client.store.getState().devicePinned
    if (p !== pinned) {
      pinned = p
      lastKey = ''
    }
    schedule()
  }
  const onSession = () => {
    lastKey = ''
    // Not only inside compute(): a sign-out and sign-in inside one coalescing window never computes signed out.
    if (useSession.getState().status !== 'authed') lastReply = null
    schedule()
  }

  const offs = [
    client.store.subscribe(onStore),
    useSession.subscribe(onSession),
    // The controller's own 5 s tick patches `now` and notifies every subscriber; only a change of what the feed reads from it
    // (a turn running, the mod online) is worth a recompute, or a hidden page rebuilds Home 12 times a minute for nothing.
    sessions.store.subscribe(schedule), // a session's wait on the owner arrives here
    ctl.store.subscribe(() => {
      const b = modBusy()
      if (b !== busy) {
        busy = b
        schedule()
      }
    }),
    sessions.store.subscribe((s, prev) => {
      if (
        s.status?.main_needs_you?.since !== prev.status?.main_needs_you?.since ||
        s.status?.main_needs_you?.kind !== prev.status?.main_needs_you?.kind ||
        s.status?.supervisor_online !== prev.status?.supervisor_online
      )
        schedule()
    }),
    ...(meta ? [meta.subscribe(schedule)] : []),
    subscribeCompanionReplies(schedule), // what the page holds or shows changes the frame
    subscribeSnoozed(schedule), // a snooze changes the page's count
    client.onFrame('reply', (f, meta) => {
      // A replay after a reconnect is not a new reply: no pet reaction for it.
      if (meta?.catchup) return
      // The same filter as the native banner (notify.ts).
      if (f.silent) return
      if (f.message.author !== 'agent') return
      const threadId = f.message.thread_id
      // Muted, or "Needs you only": notify.ts and the relay's push both keep a plain reply quiet for those, so the pet does too.
      const notify = client.store.getState().config?.threads.find((t) => t.id === threadId)?.notify
      if (notify === 'off' || notify === 'needs_you') return
      // `seq` is the relay's (`f.message.seq` is unset on the wire). No seq, no signal; it must rise.
      const seq = f.relay?.seq
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return
      if (lastReply && seq <= lastReply.seq) return
      lastReply = { thread_id: threadId, seq }
      schedule()
    }),
  ]
  const tick = setInterval(() => flush(true), opts.tickMs ?? COMPANION_TICK_MS)
  schedule()

  return {
    stop() {
      if (stopped) return
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
      if (graceTimer) clearTimeout(graceTimer)
      graceTimer = null
      clearInterval(tick)
      for (const off of offs) off()
      stopCtl()
      stopSessions()
    },
    flush,
    get dropped() {
      return dropped
    },
    get sent() {
      return sent
    },
  }
}
