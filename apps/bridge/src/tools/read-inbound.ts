// `read_inbound` (docs/OPTION-C.md): the only way a thread's own session receives the owner's messages. The supervisor
// types a fixed pointer line; this tool returns every message the hub routed to this thread that nobody has claimed
// yet, exactly as the channel notification would have carried it (content + meta: trust, kind, file paths), and claims
// each one. A message main already answered comes back as "already handled by main".
import {
  type FleetModeT,
  leadThreadFor,
  neutralizeControlTags,
  QUOTE_FORGERY_CHARS,
  threadSessionMode,
} from '@talos-app/protocol'
import { callFirstRequest, callMainSession, callWritten } from '../call-note.ts'
import type { BridgeContext } from '../context.ts'
import { receiptFrame } from '../frames-out.ts'
import { askAboutHeld, claimFirst, claimMainInbound, markLanded } from '../main-inbound.ts'
import { noteMainTurnThread, turnThreadOf } from '../main-wake.ts'
import { lookupNotes, type NotePointer } from '../memory/reflex.ts'
import { keptForSession, type Notification } from '../notify.ts'
import { isFleetLead, ledgerOf } from '../peer/fleet.ts'
import { ownFleetMode } from '../peer/fleet-mode.ts'
import { activeFleetMode } from '../peer/fleet-session.ts'
import { owesAnswer } from '../reply-debt.ts'
import { nudgeLine, reminderLine } from '../reply-debt-decide.ts'
import { publishOwnerWaiting } from '../router/owner-waiting.ts'
import { originalId } from '../sent-again-id.ts'
import { MAIN_LANE, threadLane } from '../session-lane.ts'
import { noteOutsideText } from '../trust.ts'
import { giveBackFirstReads } from '../worker/first-reads.ts'
import { CARD_TAP_LIMIT_MS, WorkerStore } from '../worker/store.ts'
import { ALWAYS_LOAD, ok } from './common.ts'
import { type ToolRecord, WORKER_NO_THREAD } from './define.ts'

/** A session's first read tells it what Main took of its messages in this time. */
export const HANDLED_LOOK_BACK_MS = 10 * 60_000
/** Per process: main-claimed ids already reported, so each is said once. */
const reported = new WeakMap<BridgeContext, { since: number; said: Set<string> }>()
const stores = new WeakMap<BridgeContext, WorkerStore>()

/** The ids whose "Seen" Main's read has told the phone (a batch comes again until acknowledged, a receipt once is enough). */
const mainSeen = new WeakMap<BridgeContext, Set<string>>()
function mainReceipts(ctx: BridgeContext, messages: ReadonlyArray<{ meta: Notification['meta'] }>) {
  const told = mainSeen.get(ctx) ?? new Set<string>()
  mainSeen.set(ctx, told)
  for (const { meta } of messages) {
    const shown = originalId(meta.message_id ?? '')
    if (!shown.startsWith('m_') || told.has(shown)) continue
    if (told.size > 1000) told.clear()
    told.add(shown)
    ctx.transport.sendEphemeral(receiptFrame(ctx.clock.now(), shown, 'seen'))
  }
}

/** What a thread session that reads with nothing new waiting is told when it was given its one more pass in a pane (no typed line carries the words). */
function nudgeNote(ctx: BridgeContext, thread: string): string | undefined {
  // read in the middle of a turn: nothing is given up here, and no age is asked, as the Mac may have slept since the pass was typed (#2269)
  const rows = (ctx.seen?.debt?.live(thread) ?? []).filter((d) => d.state === 'nudged')
  // asked while its job still runs: the words must not make it start that again
  const line = rows.some((d) => d.still && d.held_at) ? reminderLine : nudgeLine
  return rows.length ? line(rows, (t) => ctx.config.thread(t)?.name ?? t) : undefined
}

export function workerStoreOf(ctx: BridgeContext): WorkerStore {
  let s = stores.get(ctx)
  if (!s) {
    s = new WorkerStore(ctx.store.db)
    stores.set(ctx, s)
  }
  return s
}

/** An owner message as a thread session reads it: the notification, and the owner's notes it names (memory/reflex.ts). */
export type InboundMessage = Notification & { notes?: NotePointer[] }
export type ReadInboundResult = { messages: InboundMessage[]; already_handled_by_main: string[] }

/** Only what the owner himself wrote (a typed message) is searched for names: never an external sender, a hand-off, a wake, a schedule run or a card tap. */
const ownerWords = (meta: Notification['meta']) => meta.trust === 'owner' && meta.kind === 'text'

/** The notes an owner message names, for the session `lane` (session-lane.ts); none for any other kind of message.
 * Never throws and never logs the words; any failure is a message with no pointers. */
export function pointersFor(ctx: BridgeContext, note: Notification, lane: string): NotePointer[] {
  return ownerWords(note.meta) ? lookupNotes(ctx, note.content, lane) : []
}

export function readInbound(ctx: BridgeContext, thread: string, activeMode?: FleetModeT): ReadInboundResult {
  // A session that is being stopped (parked) may not read: the claims below are made at once, the answer reaches an agent that
  // may already be gone, and a claimed message is neither replayed to a worker nor fallen back to main. Nothing is claimed here,
  // so the route stays unclaimed and main's deadline falls it back, or the next session reads it.
  if (ctx.closing) return { messages: [], already_handled_by_main: [] }
  // switched off: whatever was routed here is main's now (the hub hands it over); nothing more goes out
  ctx.config.refresh()
  if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return { messages: [], already_handled_by_main: [] }
  const store = workerStoreOf(ctx)
  giveBackFirstReads(ctx.store.db, thread) // handed out for a turn it never went into (sdk-thread/first-turn.ts)
  const now = ctx.clock.now()
  const messages: InboundMessage[] = []
  const fleet = isFleetLead(ctx.config.config, thread) ? ledgerOf(ctx) : undefined
  const takeTask = (note: Notification): boolean => {
    const peer = note.meta.fleet_from
    if (!peer || !ctx.config.config.peers.some((p) => p.name === peer && p.fleet) || fleet?.isRevoked(peer))
      return false
    return ctx.store.db
      .transaction(() => {
        const ceiling = ownFleetMode(ctx)
        if (!ceiling || !fleet?.takeTask(note.meta.fleet_job ?? '', thread, now, activeMode, ceiling)) return false
        // Main can already own the route for its informational fallback. The job claim decides who runs it.
        store.claim(note.meta.message_id as string, `worker:${thread}`, now)
        noteOutsideText(ctx, note)
        return true
      })
      .immediate()
  }
  const pending: Array<{ message_id: string; notification: Notification; woke_at?: number; held_files?: boolean }> =
    store.unclaimed(thread)
  for (const note of fleet?.waitingTasks(thread, now) ?? []) {
    pending.push({ message_id: note.meta.message_id as string, notification: note })
  }
  for (const row of pending) {
    // a sub-thread that got its own lead, lost its parent or was archived since: not this session's to claim; the next tick
    // hands it to main
    const meta = row.notification.meta
    const own =
      meta.kind === 'card_action' ||
      (meta.kind === 'handoff' && meta.handoff_from !== 'thread') ||
      meta.kind === 'schedule_run' ||
      keptForSession(row.notification) ||
      meta.kind === 'fleet' ||
      !meta.thread_id
    if (!own && leadThreadFor(ctx.config.config, meta.thread_id as string) !== thread) continue
    // a message whose files could not be copied into this inbox yet is not read: the next recovery places them (router/thread-offers.ts)
    if (row.held_files) continue
    // a tap this old is never acted on: the hub ends its card (router/thread-offers.ts sweep), which may not have looked yet after a start
    if (meta.kind === 'card_action' && row.woke_at !== undefined && now - row.woke_at >= CARD_TAP_LIMIT_MS) continue
    if (meta.kind === 'fleet' && meta.fleet_type === 'TASK') {
      if (!takeTask(row.notification)) continue
    } else if (!store.claim(row.message_id, `worker:${thread}`, now)) continue
    // the same text main would get, so the same neutralising (bridge.ts setEmit): a lead reads it as JSON, which is still read
    // read again now that it is claimed: the owner may have edited it since the look above, and cannot any more
    const note = store.route(row.message_id)?.notification ?? row.notification
    const msg: InboundMessage = { ...note, content: neutralizeControlTags(note.content) }
    const notes = pointersFor(ctx, note, threadLane(thread))
    if (notes.length) msg.notes = notes
    messages.push(msg)
    ctx.seen?.debt?.arm(thread, String(meta.thread_id ?? thread), row.message_id, msg.content, meta)
    // a message sent again (`<id>~retry~<record>` or `<id>~again`) is the owner's ORIGINAL to the phone: the receipt names the id the phone knows
    const shown = originalId(row.message_id)
    if (shown.startsWith('m_')) ctx.transport.sendEphemeral(receiptFrame(now, shown, 'seen'))
  }
  if (messages.length) publishOwnerWaiting(ctx, store) // read now: the Mac must not say these are stuck
  const cursor = reported.get(ctx) ?? { since: now - HANDLED_LOOK_BACK_MS, said: new Set<string>() }
  const claims = store.handledByMainSince(thread, cursor.since)
  const handled = claims.map((c) => c.message_id).filter((id) => !cursor.said.has(id))
  // main may claim again in this same millisecond: the next read starts AT it, past the ids already said there
  reported.set(ctx, { since: now, said: new Set(claims.filter((c) => c.at >= now).map((c) => c.message_id)) })
  return { messages, already_handled_by_main: handled }
}

// Quote look-alikes a sender could use to fake a closing quote: written as JSON Unicode escapes too.
const QUOTE_ESCAPE_RE = new RegExp(`\\\\\\\\|\\\\"|[${QUOTE_FORGERY_CHARS}]`, 'gu')

// Leave literal quote marks for the envelope. Encode quotes and their look-alikes inside string values as JSON Unicode
// escapes, consuming escaped backslashes in pairs so paths and already-escaped text still round-trip.
// "Behind the curtain" relies on both the marks and the field order to tell the batch id from a sender's words (sdk-thread/trace-ids.ts).
export function inboundResult(batch: ReadInboundResult & { note?: string; batch_id?: string }) {
  return ok(
    JSON.stringify(batch).replace(QUOTE_ESCAPE_RE, (m) =>
      m === '\\\\'
        ? m
        : m === '\\"'
          ? '\\u0022'
          : m.replace(/[\s\S]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`),
    ),
  )
}

/** What the parts of a message mean, for either session. */
const MESSAGE_WORDS =
  "`file_path*`: open it with Read. `notes`: the owner's own notes the message names; read one with `memory_note_read` unless its excerpt is enough. `memory_path`: a note they attached; read it. `kind=share`: something they shared from another app, already saved (`shared_file`). `kind=bug_report`: `talos-app errors show <id>` has the whole report. `kind=wake`: a timer you set, or a job a restart cut off; do what it says. `kind=schedule_run`: `schedule_run_start` first. Read a `‹` as `<`."

/** A project opens both a pointer and an attachment through its own lookup. */
export const projectInboundWords = (words: string): string =>
  words
    .replace('`memory_note_read`', '`memory_lookup` (note: root/path)')
    .replace(
      '`memory_path`: a note they attached; read it.',
      '`memory_path`: a note they attached; open it with `memory_lookup`.',
    )

/** Said with what SDK Main is handed: which messages its answer confirms (main-inbound.ts `handedIn`), and which need `ack_batch`. */
function confirmWords(messages: readonly Notification[]): { note?: string } {
  if (!messages.length || !callMainSession()) return {}
  const byAnswer = messages.filter((m) => m.meta.thread_id && owesAnswer(m.meta)).length
  if (byAnswer === messages.length)
    return { note: '`reply`, `card` or `no_answer` in its thread confirms it: no `ack_batch`.' }
  if (byAnswer === 0) return { note: 'Confirm these with `ack_batch` when done.' }
  return { note: 'Your answer in its thread confirms an owner message; confirm the rest with `ack_batch` when done.' }
}

export const readInboundTool: ToolRecord = {
  name: 'read_inbound',
  _meta: ALWAYS_LOAD,
  group: 'worker',
  headless: false,
  ...WORKER_NO_THREAD,
  instructions: `${MESSAGE_WORDS} \`kind=handoff\`: Main's TASK; answer with \`handoff\`. With handoff_from=thread, answer with \`reply\`. When you lead a parent thread, \`reply\` in the sub-thread the message names.`,
  sdkMainInstructions: `Wakes, jobs, hand-offs and card taps repeat until \`ack_batch\`; \`delivery_id\` shows what you already answered. ${MESSAGE_WORDS}`,
  told: ['worker', 'main'],
  description:
    'Fetch the owner messages waiting for this thread session (call it when told to). Returns {messages:[{content, meta, notes?}], already_handled_by_main:[ids]}; meta is what a <channel> tag would carry (thread_id, message_id, kind, trust, file_path*); notes (owner messages only) points at notes of the owner that the message names.',
  inputSchema: {
    type: 'object',
    properties: {
      ack_batch: { type: 'string', description: 'Main SDK only: acknowledge the batch received with this ID.' },
    },
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const thread = ctx.worker?.thread
    if (!thread && ctx.mode === 'live' && ctx.env.mainSdk && !ctx.closing) {
      const ack = typeof args.ack_batch === 'string' ? args.ack_batch : undefined
      const first = callFirstRequest()
      const claimed = first
        ? claimFirst(ctx.store.db, first, callMainSession() ?? '')
        : claimMainInbound(ctx.store.db, ack, callMainSession())
      if (!claimed) return ok('') // the supervisor then tells Main to read
      const ids = claimed.messages.map((m) => Number(m.delivery_id))
      if (ids.length && !first) callWritten(() => markLanded(ctx, ids))
      askAboutHeld(ctx)
      for (const m of claimed.messages)
        ctx.seen?.debt?.arm('main', String(m.meta.thread_id ?? ''), m.meta.message_id ?? '', m.content, m.meta)
      mainReceipts(ctx, claimed.messages)
      // maybe long after they were said: Main was not running
      for (const m of claimed.messages)
        ctx.handsfree?.turns.handed(String(m.meta.message_id ?? ''), ctx.config.config.default_thread)
      // the owner's words reach SDK Main only through here (it is typed a fixed pointer line, or this very result), so this is where it is pointed at
      // the notes they name, under its own sent list (reflex-sessions/thread-main.json)
      const messages = claimed.messages.map((m) => {
        const notes = pointersFor(ctx, m, MAIN_LANE)
        return notes.length ? { ...m, notes } : m
      })
      // the thread this turn answers, for the app's Stop (a batch can span threads: the newest owner text decides)
      if (!first) noteMainTurnThread(ctx.paths.home, turnThreadOf(messages)) // that turn has not begun: the supervisor notes it
      return inboundResult({ ...claimed, messages, already_handled_by_main: [], ...confirmWords(messages) })
    }
    if (!thread) return inboundResult({ messages: [], already_handled_by_main: [] })
    ctx.config.refresh()
    const active = isFleetLead(ctx.config.config, thread) ? await activeFleetMode(ctx, thread) : undefined
    const r = readInbound(ctx, thread, active)
    if (ctx.closing) return inboundResult({ ...r, note: 'this session is stopping: nothing was read' })
    if (!r.messages.length && !r.already_handled_by_main.length)
      return inboundResult({ ...r, note: nudgeNote(ctx, thread) ?? 'nothing waiting' })
    return inboundResult(r)
  },
}
