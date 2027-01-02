import { z } from 'zod'
import { AppErrorCode } from './app-host.ts'
import { APP_MESSAGE_TEXT_MAX, APP_TOOL_INPUT_MAX, APP_TOOL_RESULT_MAX, jcsAtMost, McpCallToolResult } from './apps.ts'
import { BUG_REPORT_LIMITS } from './bug-report.ts'
import { AgentConfig } from './config.ts'
import { MAX_FRAME_BYTES, MAX_FRAME_BYTES_UNAUTH, refusalWhy, WireErrorCode } from './errors.ts'
import { FILES_KINDS, FILES_LIST_MAX, FILES_ZIP_ENTRIES_MAX, FilesEntry, FilesPath, FilesZipEntry } from './files.ts'
import { FOLDER_LIST_MAX, FOLDER_PATH_MAX, FsEntry, FsListPath } from './folders.ts'
import { FollowStateFrame } from './follow.ts'
import { frame, Osig, ownerFrame } from './frame-base.ts'
import {
  DIRECTION_TYPES,
  type Direction,
  type V2_READ_OWNER_FRAME_TYPES,
  type V2_READ_RESPONSE_FRAME_TYPES,
} from './frame-table.ts'
import { AgentSignInFrame, AgentSignInResultFrame } from './frames-agent-signin.ts'
import { AgentsMdFileFrame, AgentsMdReadFrame, AgentsMdWriteFrame } from './frames-agents-md.ts'
import {
  BrowserAckFrame,
  BrowserClosedFrame,
  BrowserCloseFrame,
  BrowserFrameFrame,
  BrowserInputFrame,
  BrowserInstallFrame,
  BrowserOpenFrame,
  BrowserTabsFrame,
} from './frames-browser.ts'
import { CARD_CODE_FEATURE, CardCodeFrame, CardCreateFrame, CardResolveFrame, CardUpdateFrame } from './frames-cards.ts'
import { FilesFolderFrame, FilesFolderResultFrame } from './frames-files-folder.ts'
import { DocumentHistory, FilesPutFrame, FilesPutResultFrame } from './frames-files-put.ts'
import { FilesSentFrame, FilesSentListFrame } from './frames-files-sent.ts'
import { HandsfreeFrame, HandsfreeResultFrame, HandsfreeSessionId } from './frames-handsfree.ts'
import { MemoryGraphFrame, MemoryGraphResultFrame } from './frames-memory-graph.ts'
import { MemoryFoldersFrame, MemoryFoldersResultFrame, MemoryRootsSetFrame } from './frames-memory-roots.ts'
import { NyxCallbackFrame, NyxConnectFrame } from './frames-nyx.ts'
import { NyxReadFrame, NyxReadResultFrame } from './frames-nyx-read.ts'
import {
  TermAckFrame,
  TermClosedFrame,
  TermCloseFrame,
  TermInputAckFrame,
  TermInputFrame,
  TermKeyFrame,
  TermOpenedFrame,
  TermOpenFrame,
  TermOutFrame,
  TermResizeFrame,
  TermResumeFrame,
} from './frames-term.ts'
import { ThreadDoneFrame } from './frames-thread-done.ts'
import { ThreadTraceRequestFrame, ThreadTraceResponseFrame } from './frames-thread-trace.ts'
import { ThreadWarmFrame } from './frames-thread-warm.ts'
import { VoiceLocalFrame, VoiceLocalResultFrame } from './frames-voice-local.ts'
import { WaitingRequestFrame, WaitingResultFrame } from './frames-waiting.ts'
import { MAX_QUERY_CHARS, MAX_QUERY_TERMS } from './fts-query.ts'
import { HealthBeat } from './health.ts'
import {
  AppRequestId,
  CardId,
  ConnId,
  DeviceId,
  IntegrationId,
  IsoTs,
  MediaId,
  MemoryPath,
  MemoryRootId,
  MsgId,
  PageCursor,
  ShareTokenId,
  ThreadId,
  Ulid,
  ViewId,
} from './ids.ts'
import { MacVersion } from './mac-update.ts'
import { McpAddedRequestFrame, McpAddedResultFrame } from './mcp-added.ts'
import { SessionMcpServersFrame } from './mcp-servers.ts'
import {
  McpSignInCompletedFrame,
  McpSignInCompleteFrame,
  McpSignInStartedFrame,
  McpSignInStartFrame,
} from './mcp-signin.ts'
import { MemoryEntry, MemoryHit, MemoryLink, MemoryRootInfo, MemoryTreePath, MessageRef } from './memory.ts'
import {
  AttachmentRef,
  Card,
  DeviceProof,
  FeatureList,
  InboxItem,
  JwkP256,
  MAX_MESSAGE_ATTACHMENTS_V2,
  Message,
  messageFilesFit,
  NormalizedEvent,
  OwnerAttachmentRef,
  Presence,
  Thread,
  ThreadStatus,
} from './models.ts'
import { PeerMessage, PeerName } from './peer.ts'
import { PluginAddRequestFrame, PluginAddResultFrame } from './plugin-add.ts'
import { Problem } from './problems.ts'
import { NativeActWire } from './push-rich.ts'
import { QuietLinesFrame } from './quiet-lines.ts'
import { ReadinessRequestFrame, ReadinessResponseFrame } from './readiness.ts'
import { OpenThreads, ReplyOpenFrame, ReplyPartialFrame } from './reply-partial.ts'
import { RunBlockRef } from './run.ts'
import {
  RunId,
  SCHEDULE_CONTROL_NEEDS_ID,
  ScheduleChange,
  ScheduleControlAction,
  ScheduleDetail,
  ScheduleId,
  ScheduleReport,
  SchedulerHealth,
  ScheduleStatusAlert,
  ScheduleStatusChange,
} from './schedules.ts'
import { SearchFilters, SearchHit, SearchIndexState, SearchSort } from './search.ts'
import { SecretGiveFrame, SecretKeysFrame, SecretKeysResultFrame, SecretResultFrame } from './secret-card.ts'
import {
  CommandName,
  CommandSource,
  MAX_CONTROL_ARGS,
  SessionControlAction,
  SessionInventory,
  SessionListItem,
  SessionState,
  SpawnKind,
} from './session.ts'
import { CappedAgentsSnapshot } from './session-agents.ts'
import { ShareContent } from './share.ts'
import { SPEAK_MAX_MARKS, SPEAK_MAX_PARTS } from './speak.ts'
import { WAITING_HASH_MAX } from './status-waiting.ts'
import {
  MAX_THREAD_SESSION_STATES,
  MainRewind,
  ThreadPermissions,
  ThreadSessionStateItem,
  WorkersStatus,
} from './thread-sessions.ts'
import { ThreadSleepFrame, ThreadUse } from './thread-use.ts'
import { TurnPushFrame } from './turn-push.ts'
import { WidgetRequestFrame, WidgetResultFrame, WidgetStateFrame, WidgetTicksFrame } from './widgets.ts'

// Sha256Ref lives in ids.ts (exported; SCHEDULES S2.1) so schedules.ts can use it without an import cycle.
// The envelope builders are in frame-base.ts and the card frames in frames-cards.ts; both are part of this module's exports.
export { Osig, RelayMeta } from './frame-base.ts'
export {
  AgentsMdFileFrame,
  AgentsMdReadFrame,
  AgentsMdWriteFrame,
  CARD_CODE_FEATURE,
  CardCodeFrame,
  CardCreateFrame,
  CardResolveFrame,
  CardUpdateFrame,
  FilesFolderFrame,
  FilesFolderResultFrame,
  FilesPutFrame,
  FilesPutResultFrame,
  FilesSentFrame,
  FilesSentListFrame,
  VoiceLocalFrame,
  VoiceLocalResultFrame,
}

// ---- connection ------------------------------------------------------------------------------------------------

export const ChallengeFrame = frame('challenge', {
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), // 32 bytes base64url
  server_time: z.number().int(),
  relay_host: z.string().min(1).max(255),
  protocol: z.literal(1),
})

/** `ready.features`: this relay understands a `standby` hello and refuses it while another bridge is connected. */
export const BRIDGE_STANDBY_FEATURE = 'bridge-standby/1'

/** Far above any real event number, and low enough that the relay can go on counting from it. */
export const SEEN_SEQ_MAX = 2 ** 50

/**
 * The relay's database went back in time: it had handed out numbers up to `from_seq` only, though the Mac had seen a higher
 * one. What happened between them is lost to the relay; every new event is numbered above `to_seq`.
 */
export const WentBack = z.object({
  from_seq: z.number().int().nonnegative(),
  to_seq: z.number().int().nonnegative(),
})
export type WentBackT = z.output<typeof WentBack>

/**
 * One run of the relay on its database. `ready` and `catchup.reset` name it to an app, and the app says it back with its
 * `last_seq`: the relay then sees when that number is from a time its database no longer holds. Either side may leave it out.
 */
const SeqRun = Ulid.optional().catch(undefined)

export const HelloBridgeFrame = frame('hello', {
  role: z.literal('bridge'),
  key_id: z.string().regex(/^[0-9a-f]{16}$/),
  sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/), // Ed25519, 64 bytes
  client: z.object({
    name: z.string().max(60),
    version: z.string().max(40),
    /** Optional capabilities, e.g. 'schedules/1' (docs/SCHEDULES.md S1.5). The relay echoes them in `presence`. */
    features: FeatureList.optional(),
  }),
  agent_config_rev: z.number().int().nonnegative(),
  /**
   * A bridge that was replaced by a newer one (close 4409) asks to come back without replacing anyone: while another bridge
   * holds the slot the relay closes this socket with 4409 again; when the slot is free it is an ordinary hello. Sent only to
   * a relay that listed `BRIDGE_STANDBY_FEATURE`; an older relay would ignore it and replace the live bridge.
   */
  standby: z.boolean().optional(),
  /**
   * The highest event number (`relay.seq`, `ready.server_seq`) this Mac has seen from this relay. Above what the relay's
   * database held, it says that database went back in time (a backup was put back). An older relay ignores it. A value that
   * cannot be one is dropped: it is never the reason a hello is refused.
   */
  seen_seq: z.number().int().nonnegative().max(SEEN_SEQ_MAX).optional().catch(undefined),
})

export const HelloAppFrame = frame('hello', {
  role: z.literal('app'),
  device_id: DeviceId,
  last_seq: z.number().int().nonnegative(), // 0 = fresh
  /** The relay's run `last_seq` was counted in. */
  seq_run: SeqRun,
  visible: z.boolean(),
  open: OpenThreads,
  client: z.object({
    version: z.string().max(40),
    standalone: z.boolean(),
    platform: z.string().max(40),
    /** What this app reads, e.g. `WIDE_FEATURES_FEATURE`. An older relay drops the key (the object is not strict). */
    features: FeatureList.optional(),
  }),
})

/**
 * An array where one item this build cannot read is dropped and the rest survive. A new card or message kind must never
 * be the reason a whole `ready` or history page is lost (an older app meets the next kind exactly like this).
 */
function tolerantArray<T extends z.ZodType>(item: T, max?: number) {
  return (max === undefined ? z.array(z.unknown()) : z.array(z.unknown()).max(max)).transform((xs) =>
    xs.flatMap((x) => {
      const r = item.safeParse(x)
      return r.success ? [r.data as z.output<T>] : []
    }),
  )
}

export const ReadyFrame = frame('ready', {
  session_id: z.string().min(1).max(64),
  policy: z.object({ max_frame_bytes: z.number().int(), ping_ms: z.number().int() }),
  server_seq: z.number().int().nonnegative(),
  presence: Presence,
  /**
   * bridge only: the last time the relay's database went back in time, in every `ready` since. It is news to a Mac whose
   * highest seen number, before this `ready`, is below `to_seq`.
   */
  went_back: WentBack.optional().catch(undefined),
  // app only
  /** Left out when a `catchup.reset` follows because the relay's database went back in time: that frame names it then. */
  seq_run: SeqRun,
  agent_config: AgentConfig.optional(),
  // Audit O2: an element this build cannot read (a newer thread kind or notify mode, a newer status state, a key a newer
  // Mac added to the session state) costs that element or field, never the whole frame: a `ready` that does not parse
  // never arrives, and the app would sit on "connecting". The app notes what was left out (unknownOfReady).
  threads: tolerantArray(Thread).optional(),
  open_cards: tolerantArray(Card).optional(),
  unread: z.record(ThreadId, z.number().int().nonnegative()).optional(),
  /**
   * Per thread, the relay's read mark (`thread.read` up_to_seq). Unread counts only some events (a silent reply is stored
   * and shown but never counted), so "the first unread message" is the first counting row above this seq, never a count
   * taken from the end. A relay from before this field omits it; the app then falls back to the count.
   */
  read_upto: z.record(z.string().max(80), z.number().int().nonnegative()).optional().catch(undefined),
  /**
   * Messages the relay dropped at the end of its buffer window without the Mac ever taking them (receipt `not_delivered`),
   * newest first, for 7 days after. A device that was away when the live receipt went out learns here.
   */
  not_delivered: z.array(MsgId).max(200).optional().catch(undefined),
  /** Messages still on the relay until their device is paired with the Mac (receipt `waiting`), newest first. Absent: none. */
  waiting: z.array(MsgId).max(200).optional().catch(undefined),
  /** When each thread was last used and which ones sleep (thread-use.ts). Absent from an older relay. */
  thread_use: ThreadUse.optional().catch(undefined),
  statuses: tolerantArray(ThreadStatus).optional(),
  /** What the RELAY supports (e.g. 'schedules/1'). The bridge mints no schedule card until this lists it (S1.5). */
  features: FeatureList.optional(),
  // app only, docs/CLAUDE-CODE.md C2.5: the last session.state / session.inventory / session.list the relay saw
  session_state: SessionState.optional().catch(undefined),
  session_inventory: SessionInventory.optional().catch(undefined),
  session_list: tolerantArray(SessionListItem, 200).optional().catch(undefined),
  // app only, docs/OPTION-C.md 9: the last workers.status the relay saw
  workers_status: WorkersStatus.optional().catch(undefined), // never the reason a whole `ready` is dropped
  /** app only, docs/OPTION-C.md 9.3: each thread session's last session.state (main's stays in session_state). */
  thread_session_states: z.array(ThreadSessionStateItem).max(MAX_THREAD_SESSION_STATES).optional().catch(undefined),
  /** docs/SUBAGENTS.md: the last session.agents snapshot, kept in relay memory only. */
  session_agents: CappedAgentsSnapshot.optional().catch(undefined),
})

export const PingFrame = frame('ping', {
  nonce: z.string().max(64),
  /** Relay to bridge: replaces the separate ping for the latest event number. */
  server_seq: z.number().int().nonnegative().optional().catch(undefined),
  /** Relay to Mac only, when the count used for the thread limit changes between handshakes. */
  legacy_threads: z.boolean().optional().catch(undefined),
})
export const PongFrame = frame('pong', {
  nonce: z.string().max(64),
  /** relay -> bridge: the relay's highest event number now, so the Mac also counts rows that are never sent to it. */
  server_seq: z.number().int().nonnegative().optional().catch(undefined),
})

/**
 * Two-stage acknowledgement (bridge hop, relay->bridge frames that become channel notifications):
 *   stage 'delivered' (default, also when `stage` is absent): the receiver has the frame and stored it durably.
 *   stage 'consumed': the bridge pushed it into the Claude session as a channel notification (or rejected it, after
 *   sending `error`).
 * The relay keeps a bridge-bound consumable frame in its replay buffer until it is `consumed`, and on every bridge hello
 * re-sends all unconsumed ones in `relay.seq` order. The bridge dedupes on `id` when it notifies.
 */
export const AckStage = z.enum(['delivered', 'consumed'])
/**
 * `applied: true` on the ack of a schedule.patch means the Mac applied a Save from the owner's own schedule form: there is no card
 * to wait for. Other peers ignore the key (an ack is not strict), and an app from before it sees a plain ack.
 */
export const AckFrame = frame('ack', {
  ref: Ulid,
  seq: z.number().int().optional(),
  stage: AckStage.optional(),
  applied: z.literal(true).optional(),
})

/**
 * bridge -> relay, optional hint: "re-send these unconsumed frame ids". The relay re-sends the ones it still holds (in
 * `relay.seq` order, original bytes) and ignores unknown ids. Not required for correctness: the relay already re-sends
 * everything unconsumed on hello.
 */
export const ReplayRequestFrame = frame('replay.request', { ids: z.array(Ulid).min(1).max(200) })

export const ErrorFrame = frame('error', {
  ref: Ulid.optional(),
  code: WireErrorCode,
  message: z.string().max(500), // safe, no secrets
  /** Per-field errors so a form can show each under its field (docs/SCHEDULES.md S2.2). */
  fields: z
    .array(z.strictObject({ path: z.string().max(80), message: z.string().max(200) }))
    .max(20)
    .optional(),
  /** With `device_not_pinned` for an owner message: nothing was refused, it waits on the relay until its device is paired. */
  waiting: z.literal(true).optional().catch(undefined),
})

// ---- messaging --------------------------------------------------------------------------------------------------

export const MessageFrame = ownerFrame('message', {
  /** Spoken text uses the ordinary signed outbox. It can never carry a card answer. */
  handsfree: HandsfreeSessionId.optional(),
  thread_id: ThreadId,
  client_msg_id: MsgId,
  text: z.string().max(32_000),
  reply_to: MsgId.optional(),
  attachments: z.array(OwnerAttachmentRef).max(MAX_MESSAGE_ATTACHMENTS_V2).refine(messageFilesFit),
  /** `run` is the owner's tap on a Run button (see `run.ts`); only a Mac that lists `run/1` accepts it. */
  intent: z.enum(['what_did_i_miss', 'run']).optional(),
  /** The block a Run is for (`run.ts`); the Mac refuses a Run without it. */
  run_block: RunBlockRef.optional(),
  /**
   * Where a Run runs (`run.ts`, RUN_PANE_FEATURE): `pane` = in the owner's Terminal pane in the Mac app, instead of handed to
   * the agent. Only with `intent: 'run'`. Routing only: the Mac app writes to the pane only after a real click in its own
   * window within 2 s, so a Run signed anywhere else never reaches the shell.
   */
  run_where: z.enum(['pane']).optional(),
  /** When the words were first written, on a frame signed again because it waited too long (`original-ts/1`). */
  original_ts: IsoTs.optional(),
  /** Memory notes for [Ask {agent}]; only when the bridge advertises `memory/1`. */
  refs: z.array(MessageRef).max(5).optional(),
  /** The shared material from the signed `/share` page. `text` is then the typed note ONLY. */
  share_content: ShareContent.optional(),
})

export const MessageStoredFrame = frame('message.stored', { client_msg_id: MsgId, message: Message })

export const TranscriptFrame = frame('transcript', {
  message_id: MsgId,
  text: z.string(),
  engine: z.string().max(40),
  status: z.enum(['pending', 'done', 'failed']),
})

export const ReplyFrame = frame('reply', {
  message: Message,
  silent: z.boolean().optional(),
  /**
   * `false`: the relay sends this reply no push (APNs, ntfy, web push); in every other way it is an ordinary reply (stored, counted
   * unread, an in-app banner), unlike `silent`. The bridge marks a dedicated thread session's replies so while the relay lists
   * turn-push/1: the turn pushes once at its end (turn-push.ts). Read tolerantly (any value; only `false` skips the push), and an older
   * relay ignores it and pushes the reply as it always did.
   */
  push: z.unknown().optional(),
  /**
   * The notice of a setting the agent changed that decides which alerts reach the owner: the relay pushes it as `settings_changed`,
   * through the quiet window, the master switch and thread alerts. An older relay ignores the field and pushes a plain reply.
   */
  settings_changed: z.literal(true).optional(),
  /**
   * The line for a send made without a card because the owner always allows its kind (always-allow.ts): the relay pushes it as
   * `sent_always_allowed`, through the quiet window, the master switch and thread alerts, so such a send is never unseen.
   */
  sent_always_allowed: z.literal(true).optional(),
  /**
   * The bridge's fixed notice that a shell was opened on the Mac, from `device_id` (term/wiring.ts). The relay pushes it as `shell_opened`:
   * through the quiet window and the master switch, to every device EXCEPT the one that opened it. Honoured only for a `system` reply whose
   * text is the fixed notice (`isShellOpenedText`); anything else is an ordinary reply. An older relay ignores the field.
   */
  shell_opened: z.strictObject({ device_id: DeviceId }).optional(),
  /**
   * How the agent's turn ended, on the one reply the bridge pushes per turn end: the relay's push then says "Done in {thread}" (or
   * Needs you, Failed) and the sealed copy starts "Done: {first line}" (REPLY_OUTCOMES). Absent: today's "New reply in {thread}".
   * An older relay ignores the field (the frame is not strict). Read tolerantly, like a grant's scopes: any value is taken, and one
   * this build does not know (another word, a number, an object) is today's words (`asReplyOutcome` at each use), never a refused
   * reply: the message itself must not be lost over its push's wording.
   */
  outcome: z.unknown().optional(),
})

/**
 * `not_delivered` (D38): the relay dropped the message at the end of its buffer window and the Mac never took it, or the
 * Mac refused it. It is relay-sent only; the bridge reports `delivered` and `seen`, and `waiting` to a relay that lists
 * WAITING_FEATURE: the message came from a device this Mac has not paired, and stays on the relay until it is.
 */
export const ReceiptFrame = frame('receipt', {
  message_id: MsgId,
  state: z.enum(['waiting', 'delivered', 'seen', 'not_delivered']),
})

/**
 * The line put in the thread when the Mac refuses an owner message the relay had already taken (an unknown thread, a
 * phone clock too far off). The relay stores it for every device; the sender's app adds it too, for a relay that does not.
 */
export function refusedMessageNote(code: string, message: string): string {
  const why = refusalWhy(
    code,
    message,
    code === 'bad_frame' ? 'Check that the thread is still there and Talos is up to date.' : '',
  )
  return `Your Mac did not take a message. ${why}`.trim()
}
/**
 * That line's row id, made from the id of the Mac's `error` frame, so the relay's row and the app's own are one row. `part`: a
 * further row of the same note (gone-thread-note.ts). It changes the first random character of the ULID, not the last: ids
 * made in the same millisecond count up from the end.
 */
export function refusedMessageNoteId(errorFrameId: string, part = 0): string {
  if (part === 0) return `m_${errorFrameId}`
  const digits = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  const moved = digits[(digits.indexOf(errorFrameId[10] ?? '0') + part) % digits.length]
  return `m_${errorFrameId.slice(0, 10)}${moved}${errorFrameId.slice(11)}`
}
/** In `ready.features`: this relay keeps the receipt `waiting`, and reads `error.waiting` as a note and not as a refusal. */
export const WAITING_FEATURE = 'message-waiting/1'

/** `ThreadStatus` fields sit directly on the frame. */
export const StatusFrame = frame('status', ThreadStatus.shape)
/** `Presence` fields sit directly on the frame. */
export const PresenceFrame = frame('presence', Presence.shape)

// ---- hooks and inbox --------------------------------------------------------------------------------------------

export const HookEventFrame = frame('hook.event', {
  event: NormalizedEvent,
  delivery: z.enum(['live', 'backlog']),
})

export const HookDigestFrame = frame('hook.digest', {
  window: z.object({ start: IsoTs, end: IsoTs }),
  threads: z.array(z.object({ thread_id: ThreadId, counts: z.partialRecord(IntegrationId, z.number().int()) })),
  events: z.array(NormalizedEvent).max(200),
})

export const InboxItemFrame = frame('inbox.item', { item: InboxItem })

export const InboxUpdateFrame = frame('inbox.update', {
  event_id: z.string(),
  state: InboxItem.shape.state.optional(),
  /** Apply only while the item is still in this state; otherwise the change is a no-op that is still acked. A late "read" from a tab that opened the item sends `new`, so it cannot undo Done set elsewhere. */
  if_state: InboxItem.shape.state.optional(),
  snooze_until: IsoTs.optional(),
  priority: z.enum(['high', 'normal', 'low']).optional(),
  agent_summary: z.string().max(140).optional(),
  card_id: CardId.optional(),
})

// ---- threads and config -----------------------------------------------------------------------------------------

export const ThreadUpsertFrame = frame('thread.upsert', { thread: Thread })
export const ThreadArchiveFrame = frame('thread.archive', { thread_id: ThreadId })
/**
 * The app sends `thread_id` and `up_to_seq`; the relay raises its read mark and tells the owner's OTHER devices, adding
 * `count`: the unread count it still holds for the thread. An app never sets `count` (the relay overwrites it), and a relay
 * from before this field omits it.
 */
export const ThreadReadFrame = frame('thread.read', {
  thread_id: ThreadId,
  up_to_seq: z.number().int(),
  count: z.number().int().nonnegative().optional().catch(undefined),
})
/**
 * Mark unread (D36). The app sends only `thread_id`; the relay lowers its read mark (it never lowered before: `thread.read`
 * is a max) and answers EVERY device, the sender included, with the same frame carrying the truth. `up_to_seq` is the new
 * read mark (absent when the thread has no counting row left in the buffer: the relay then keeps a manual flag), `count`
 * is the unread count the relay now holds for the thread.
 */
export const ThreadUnreadFrame = frame('thread.unread', {
  thread_id: ThreadId,
  up_to_seq: z.number().int().nonnegative().optional().catch(undefined),
  count: z.number().int().nonnegative().optional().catch(undefined),
})

export const ConfigSyncFrame = frame('config.sync', {
  config: AgentConfig,
  rev: z.number().int().nonnegative(),
  /** The `config.patch` id this sync applies, so the app that sent it knows the Mac saved it (docs/THREADS.md). */
  applied: z.string().min(1).max(64).optional(),
})

export const ConfigPatchFrame = ownerFrame('config.patch', {
  base_rev: z.number().int().nonnegative(),
  patch: z.record(z.string(), z.unknown()), // RFC 7386 JSON merge patch
  stepup_token: z.string().max(200).optional(), // old apps only (the passkey step-up, removed 2026-11-14): stripped, never read
})

// ---- catch-up and history ---------------------------------------------------------------------------------------

export const CatchupBatchFrame = frame('catchup.batch', {
  from_seq: z.number().int(),
  to_seq: z.number().int(),
  frames: z.array(z.looseObject({ type: z.string() })).max(200), // stored frames, each parsed by the app with parseFrame
  more: z.boolean(),
})
export const CatchupResetFrame = frame('catchup.reset', { min_seq: z.number().int(), seq_run: SeqRun })
export const CatchupRequestFrame = frame('catchup.request', { since_seq: z.number().int().nonnegative() })
export const CatchupSummaryFrame = frame('catchup.summary', {
  since_seq: z.number().int(),
  threads: z.array(
    z.object({ thread_id: ThreadId, unread: z.number().int(), last_ts: IsoTs.nullable(), needs_you: z.boolean() }),
  ),
  open_cards: z.number().int(),
  overnight: z.object({ counts: z.record(z.string(), z.number().int()) }).optional(),
})

/** In an app's `hello.client.features`: this app takes `catchup.snapshot`. The relay never sends it to one that did not say so. */
export const CATCHUP_SNAPSHOT_FEATURE = 'catchup-snapshot/1'

/**
 * Where things stand now, sent once instead of every missed frame when a device was away too long (relay catchup-snapshot.ts).
 * `threads` are the threads that got a row the device missed: it drops the rows it holds of those, shows `messages` (the newest
 * rows of each, as a history page has them) and scrolls back for the rest. Every other thread is still complete. Pending cards, threads, settings and
 * unread counts are in `ready`; the inbox is asked for over HTTP.
 */
export const CatchupSnapshotFrame = frame('catchup.snapshot', {
  to_seq: z.number().int().nonnegative(),
  threads: z.array(ThreadId),
  messages: tolerantArray(Message),
  /** Cards that were made or changed meanwhile and no longer wait for an answer, as they are now. */
  cards: tolerantArray(Card),
  /** Every card that still waits. One the device holds as waiting that is in neither list has ended. */
  pending: z.array(CardId),
  /** Delivery marks that moved meanwhile, for the rows the device keeps. */
  receipts: z.array(z.object({ message_id: MsgId, state: z.enum(['delivered', 'seen', 'not_delivered']) })),
  /** App views that ended meanwhile (the last `app.update` of each). */
  app_states: z.array(
    z.object({
      view_id: ViewId,
      state: z.enum(['superseded', 'closed', 'revoked']),
      reason: z.string().max(200).optional(),
    }),
  ),
})

export const HistoryRequestFrame = frame('history.request', {
  request_id: z.string().min(1).max(64),
  thread_id: ThreadId,
  before_seq: z.number().int().optional(),
  before_ts: IsoTs.optional(),
  // The search context view: at most one of these; the bridge pages on `ord`. Any of them
  // sends the request to the Mac (an `around_id` inside the relay's buffer may be served from it while the Mac is off).
  before_id: MsgId.optional(),
  after_id: MsgId.optional(),
  around_id: MsgId.optional(),
  limit: z.number().int().min(1).max(100),
  // Signed reads: the Mac serves a page only for a request the pinned owner device signed (docs/PROTOCOL.md "Signed
  // history reads"). Optional on the wire so an old app's unsigned request still parses and is answered with an
  // "update the app" error rather than dropped; the signature is checked on the RAW JSON like every owner frame.
  device_id: DeviceId.optional(),
  osig: Osig.optional(),
}).superRefine((f, ctx) => {
  const n = [f.before_id, f.after_id, f.around_id].filter((x) => x !== undefined).length
  if (n > 1)
    ctx.addIssue({ code: 'custom', path: ['around_id'], message: 'at most one of before_id, after_id, around_id' })
})
/** What the Mac answers (`error{code:'sig_invalid'}`) to an unsigned `history.request`, so an old app can say why. */
export const HISTORY_UPDATE_APP_MESSAGE = 'Update the Talos app to page through history.'
export const HistoryPageFrame = frame('history.page', {
  request_id: z.string().min(1).max(64),
  thread_id: ThreadId,
  messages: tolerantArray(Message),
  has_more: z.boolean(),
  unavailable: z.literal('mac_offline').optional(),
  /** Context view paging: newer messages remain after this page. */
  has_newer: z.boolean().optional(),
  /** The `around_id` echoed. */
  anchor_id: MsgId.optional(),
})

/**
 * Asks the Mac to re-upload a file older than the relay's buffer. A signed read like `history.request`: the Mac
 * re-uploads only for a request a pinned owner device signed (docs/PROTOCOL.md "Signed history reads"). `device_id` and
 * `osig` are optional on the wire so an old app's unsigned frame still parses and is refused with an "update the app"
 * error rather than dropped; the signature is checked on the RAW JSON.
 */
export const MediaFetchFrame = frame('media.fetch', {
  media_id: MediaId,
  device_id: DeviceId.optional(),
  osig: Osig.optional(),
})
/** What the Mac answers to an unsigned `media.fetch`, so an old app can say why. */
export const MEDIA_FETCH_UPDATE_APP_MESSAGE = 'Update the Talos app to load older files.'
export const MediaReadyFrame = frame('media.ready', { media_id: MediaId })
export const VisibilityFrame = frame('visibility', { state: z.enum(['visible', 'hidden']), open: OpenThreads })

// ---- devices ----------------------------------------------------------------------------------------------------

export const DeviceEnrolledFrame = frame('device.enrolled', {
  device: z.object({ id: DeviceId, name: z.string().max(80), pubkey_jwk: JwkP256 }),
  binding: z.string().min(1).max(200),
  code_id: z.string().min(1).max(64),
  credential_id: z.string().min(1).max(512),
  /** The passkey's COSE public key (base64url), covered by `binding` (docs/CLAUDE-CODE.md C3.6). */
  credential_public_key: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,2048}$/)
    .optional(),
  /**
   * The device key's own signature over this enrollment (device-proof.ts), there when the relay already knew the device and
   * asked for it. The Mac checks it itself against the key it pinned; without it, a pinned device is asked about like a new one.
   */
  proof: DeviceProof.optional(),
})
export const DevicePinnedFrame = frame('device.pinned', {
  device_id: DeviceId,
  ok: z.boolean(),
  reason: z.enum(['declined', 'bad_binding', 'code_unknown', 'revoked']).optional(),
  /**
   * Only from an older bridge: the agent's first device ever, on an agent never set up. An older app then started the setup
   * interview by itself; now the bridge greets instead (apps/bridge/src/onboarding-hello.ts) and the app ignores this.
   */
  first: z.literal(true).optional(),
  /** With `ok`: the Mac had pinned this device before and it proved its key, so it signed in again and nobody was asked. */
  again: z.literal(true).optional(),
})
export const DeviceRevokedFrame = frame('device.revoked', { device_id: DeviceId })

// ---- BYOR phase 4: the Mac proves it is the one behind this relay (docs/specs/BYOR-phase4-frame.md S3) ----------------------
// Neither is durable or consumable, and neither is ever in an outbox: the relay asks the LIVE Mac while a phone's HTTP call
// waits, and a request that cannot be answered now is simply not answered. `ref` is the request's id, as `ack.ref`.
/** One rotation certificate: the OLD key signed `certBytes(relay_id, old fp, new fp)` (bridge-attest.ts). */
export const RotationCert = z.strictObject({
  relay_id: z.string().regex(/^r_[a-z2-7]{20}$/),
  old_pubkey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  new_pubkey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
})
export const AttestRequestFrame = frame('attest.request', { nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
export const AttestResponseFrame = frame('attest.response', {
  ref: Ulid,
  pubkey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  chain: z.array(RotationCert).max(8),
})

// ---- schedules (docs/SCHEDULES.md S2.2) ------------------------------------------------------------------------
// None of these are durable or consumable: they need the Mac now, so the relay never stores or buffers them. With the
// Mac offline the relay answers error{ref, code:'mac_offline'} at once. Every signed one is answered by the bridge with
// ack{ref} (no seq) or error{ref, code, message, fields?}.

/**
 * `app_features`: what THIS app can read (`schedules/2`: several fire times, meta). The bridge sends a job that needs it only to
 * an app that said so; the relay's own feature list is for discovery, not for deciding what an app can parse. Absent = an app
 * from before it.
 */
export const AppReads = z.array(z.string().max(40)).max(10).optional()
export const SchedulesListFrame = ownerFrame('schedules.list', { request_id: Ulid, app_features: AppReads })
/** Routed only to the socket that asked (by request_id). */
// `snapshot` is checked here only for `protocol`; the app runs parseScheduleSnapshot() (protocol first, then the strict
// ScheduleSnapshot) so a newer bridge reads as "update the app", not as a bad frame (S1.5).
export const SchedulesSnapshotFrame = frame('schedules.snapshot', {
  request_id: Ulid,
  snapshot: z.looseObject({ protocol: z.number().int() }),
})
export const ScheduleGetFrame = ownerFrame('schedule.get', {
  request_id: Ulid,
  schedule_id: ScheduleId,
  report_run_id: RunId.nullable(),
  app_features: AppReads,
})
/** Not found is error{code:'schedule_not_found'}, never a detail. */
export const ScheduleDetailFrame = frame('schedule.detail', {
  request_id: Ulid,
  detail: ScheduleDetail,
  report: ScheduleReport.nullable(),
})
/**
 * Writes nothing: the bridge validates and answers with a `card.create` (kind 'schedule').
 * `form_save: true` means "Save in my own schedule form": the owner pressed Save there, and a create or update applies at once
 * instead of waiting for a tap on its card. It is one more field of the signed frame, so the device signature covers it
 * (`ownerSignedString` keeps every field but `osig`, `relay` and `stepup_token`): nothing but the owner's device can add it, and
 * adding or removing it after signing breaks the signature. A bridge from before this field refuses the whole frame (the frame is
 * strict), so the app sends it again without the field.
 */
export const SchedulePatchFrame = ownerFrame('schedule.patch', {
  change: ScheduleChange,
  thread_id: ThreadId,
  form_save: z.literal(true).optional(),
})
export const ScheduleRunNowFrame = ownerFrame('schedule.run_now', {
  schedule_id: ScheduleId,
  again: z.boolean(),
  where: z.enum(['default', 'session']), // 'session' only for a non-restricted headless job (S5.3)
})
export const ScheduleControlFrame = ownerFrame('schedule.control', {
  action: ScheduleControlAction,
  schedule_id: ScheduleId.nullable(),
}).superRefine((f, ctx) => {
  const needs = (SCHEDULE_CONTROL_NEEDS_ID as readonly string[]).includes(f.action)
  if (needs && f.schedule_id === null)
    ctx.addIssue({ code: 'custom', path: ['schedule_id'], message: `${f.action} needs a schedule_id` })
  if (!needs && f.schedule_id !== null)
    ctx.addIssue({ code: 'custom', path: ['schedule_id'], message: `${f.action} takes schedule_id null` })
})
/** An invalidation signal, not data: ids and hashes only, never a name or prompt. Fanned out to every app socket. */
export const ScheduleStatusFrame = frame('schedule.status', {
  health: SchedulerHealth,
  changed: z.array(ScheduleStatusChange).max(200),
  removed: z.array(ScheduleId).max(200),
  alert: ScheduleStatusAlert.nullable(),
})

// ---- Heartbeat test run (docs/HEARTBEAT.md "In the app") ---------------------------------------------------------------
// Same rules as the schedule frames above: signed by the owner device, never stored or buffered by the relay, answered by a
// frame routed back to the asking socket, `mac_offline` at once with no Mac. The frame is read-tolerant on purpose: `config`
// is an open object and `window_h` any small whole number, because the relay is not the judge of either (the Mac is), and a
// closed list here would turn a newer app's frame away whole (the lesson of work.enabled). Gated by `HEARTBEAT_FEATURE`.
export const HeartbeatTestFrame = ownerFrame('heartbeat.test', {
  request_id: Ulid,
  config: z
    .record(z.string(), z.unknown())
    .refine((c) => new TextEncoder().encode(JSON.stringify(c)).length <= 8192, 'config is too big'),
  window_h: z.number().int().min(1).max(168),
  with_agent: z.boolean(),
})
/** `result` is read by the app with parseHeartbeatTestResult(); here it only has to be an object. Routed to the asking socket. */
export const HeartbeatTestResultFrame = frame('heartbeat.test_result', {
  request_id: Ulid,
  result: z.record(z.string(), z.unknown()),
})

// ---- Claude Code session (docs/CLAUDE-CODE.md C2.5, C4.6) -------------------------------------------------------
// session.control and session.spawn are durable and consumable, with "consumed" meaning "the result was recorded" (in
// history.sqlite), not "pushed as a notification": a relay replay after a bridge restart then finds the id in the
// persisted seen-ids and re-sends the stored result instead of running twice (a history kept aside has no stored ids: the bridge then refuses a
// control signed before the reset, see history-recover.ts). Their rows are in frame-table.ts; session.spawn's says
// `live: false`, because the bridge and relay ignore it for now (fail closed).

export const SessionStateFrame = frame('session.state', { state: SessionState })
export const SessionInventoryFrame = frame('session.inventory', { inventory: SessionInventory })
/** One SDK thread's own `/` list (SESSION_THREAD_COMMANDS_FEATURE): `thread_id` is the thread whose session has it (its lead). Ephemeral, like session.inventory. */
export const SessionThreadInventoryFrame = frame('session.thread_inventory', {
  thread_id: ThreadId,
  inventory: SessionInventory,
})
/** The unchanged lists, each by the id of the frame that carried it whole on this connection: Main's, and the SDK threads'. Ephemeral. */
export const SessionInventorySameFrame = frame('session.inventory_same', {
  main: Ulid.optional(),
  threads: z.array(Ulid).max(64).optional(),
})
export const SessionControlFrame = ownerFrame('session.control', {
  control_id: Ulid,
  thread_id: ThreadId,
  action: SessionControlAction, // `action:'model'` was dropped in rev 2: a model switch is command 'model'
  turn_id: z.string().min(1).max(64).optional(), // required for stop: the turn the phone showed
  command: CommandName.optional(), // builtin name, only with action 'command'
  source: CommandSource.optional(), // required with command and type_command, keyed on (source, name); `command` takes builtin only (superRefine), `type_command` the listed row's own source
  args: z.string().max(MAX_CONTROL_ARGS).optional(),
  stepup: z.unknown().optional(), // old apps only (the passkey step-up, removed 2026-11-14): accepted, never read
  agent_id: z.string().min(1).max(80).optional(), // required for agent_stop: the row the phone showed (SUBAGENTS.md)
}).superRefine((f, ctx) => {
  if ((f.action === 'agent_stop') !== (f.agent_id !== undefined))
    ctx.addIssue({ code: 'custom', path: ['agent_id'], message: 'agent_stop needs agent_id; other actions none' })
  if (f.action === 'agent_stop' && f.args !== undefined)
    ctx.addIssue({ code: 'custom', path: ['args'], message: 'agent_stop takes no args' })
  if (f.action === 'stop' && f.turn_id === undefined)
    ctx.addIssue({ code: 'custom', path: ['turn_id'], message: 'stop needs the turn_id the phone showed' })
  if (f.action !== 'stop' && f.turn_id !== undefined)
    ctx.addIssue({ code: 'custom', path: ['turn_id'], message: 'only stop takes turn_id' })
  const named = f.action === 'command' || f.action === 'type_command'
  if (named && f.command === undefined)
    ctx.addIssue({ code: 'custom', path: ['command'], message: 'command needs a command' })
  if (!named && f.command !== undefined)
    ctx.addIssue({ code: 'custom', path: ['command'], message: 'only command takes command' })
  if (named !== (f.source !== undefined))
    ctx.addIssue({
      code: 'custom',
      path: ['source'],
      message: 'command and type_command take a source; other actions none',
    })
  if (f.action === 'command' && f.source !== undefined && f.source !== 'builtin')
    ctx.addIssue({ code: 'custom', path: ['source'], message: "command takes source 'builtin'" })
})
export const SessionControlResultFrame = frame('session.control.result', {
  control_id: Ulid,
  ok: z.boolean(),
  code: WireErrorCode.optional(),
  text: z.string().max(4000), // plain
  at: IsoTs,
})
/**
 * docs/SUBAGENTS.md: the session's subagents, teammates, shells and monitors. Not durable: the relay keeps the last one
 * in memory for `ready.session_agents` and never stores, pushes or logs it. Over AGENT_LIMITS.frameBytes is refused.
 */
export const SessionAgentsFrame = frame('session.agents', { agents: CappedAgentsSnapshot })
export const SessionListFrame = frame('session.list', { sessions: z.array(SessionListItem).max(200), at: IsoTs })
export const SessionSpawnFrame = ownerFrame('session.spawn', {
  spawn_id: Ulid,
  thread_id: ThreadId,
  kind: SpawnKind,
  prompt: z.string().min(1).max(4000),
})

// ---- Option C: per-thread sessions (docs/OPTION-C.md 9.1) ------------------------------------------------------------
// `thread.session.control` follows `session.control`: signed, durable until the bridge records its result, answered with
// `session.control.result` under the same `control_id`. The relay only passes it through. `workers.status` follows
// `session.state`: not durable, the relay keeps the last one for `ready`.

/**
 * In `ready.features`: this relay passes the `rewind` action. Whether the connected bridge runs it is `WorkersStatus.rewind`: an older one of
 * either refuses the whole frame, so an app offers it only with both.
 */
export const REWIND_FEATURE = 'chat-rewind/1'
export const MAIN_REWIND_FEATURE = 'main-rewind/1'
export const THREAD_PERMISSIONS_FEATURE = 'thread-permissions/1'
/**
 * `main_take` is the owner's tap on a thread's "N messages waiting · Have Main take it" line: it hands the messages parked for that thread to
 * Main (never automatic). It names the list the owner saw by `ids_hash`; the bridge refuses it when the list changed since. An older relay's
 * enum does not know it and refuses the whole frame, so an app sends it only to a relay that lists MAIN_TAKE_FEATURE.
 */
export const MAIN_TAKE_FEATURE = 'main-take/1'
/** `cancel_wake` removes one pending `wake_me` timer (`wake_id`) of that thread's session, or of main when `thread_id` is main's. */
export const ThreadSessionAction = z.enum([
  'park',
  'resume',
  'restart',
  'fresh',
  'cancel_wake',
  'rewind',
  'main_take',
  'permissions',
])
export type ThreadSessionActionT = z.infer<typeof ThreadSessionAction>
export const ThreadSessionControlFrame = ownerFrame('thread.session.control', {
  control_id: Ulid,
  thread_id: ThreadId,
  action: ThreadSessionAction,
  permissions: ThreadPermissions.optional(),
  wake_id: z.string().max(64).optional(), // cancel_wake only; the bridge checks the id and that the wake is that lane's
  message_id: MsgId.optional(),
  main_rewind: MainRewind.extend({ after: z.number().int().positive() }).optional(),
  ids_hash: z.string().min(1).max(WAITING_HASH_MAX).optional(), // main_take only: the hash of the waiting list the owner saw
})
  .refine((f) => (f.action === 'permissions') === (f.permissions !== undefined), {
    path: ['permissions'],
    message: 'only permissions names a mode and a running chat',
  })
  .refine(
    (f) =>
      !f.main_rewind ||
      (f.action === 'rewind' && f.thread_id === f.main_rewind.thread_id && f.main_rewind.after < f.main_rewind.through),
  )
  .refine((f) => (f.action === 'rewind') === (f.message_id !== undefined), {
    path: ['message_id'],
    message: 'only rewind names a message',
  })
  .refine((f) => (f.action === 'main_take') === (f.ids_hash !== undefined), {
    path: ['ids_hash'],
    message: 'only main_take names a list',
  })
export const WorkersStatusFrame = frame('workers.status', { status: WorkersStatus })

// ---- Phone recovery -----------------------------------------------------------------------------------------------
// `agent.recover` carries the owner’s restart, stop and start actions from the phone. It follows
// `thread.session.control`: signed, durable until the bridge records its result, answered with `agent.recover.result`
// under the same `control_id`. No agent is involved: the bridge hands the request to the Mac app through a file.
// Putting back the last good setup is not a phone action: the Mac cannot tell a restore the phone asked for from one the
// agent asked for, so it is done at the Mac (menu and Terminal). An older app may still send `restore_last_good`. The
// frame's `action` therefore parses as any short string, so an old or unknown value reaches the relay and bridge, which
// refuse it in words (RECOVER_NEEDS_MAC_TEXT) instead of dropping the frame. `stepup_token` is still accepted from an
// old app and is stripped and ignored.

export const MAIN_CONTROL_FEATURE = 'main-control/1'
export const AgentRecoverAction = z.enum(['restart', 'stop', 'start'])
export type AgentRecoverActionT = z.infer<typeof AgentRecoverAction>
export const RECOVER_NEEDS_MAC_TEXT =
  'This needs the Mac now. To put back the last good setup, use the Talos menu on your Mac: Restore last good setup.'
/** The bridge only knows the request file was written; the Mac app may still refuse it and sends no answer back. */
export const RECOVER_SENT_TEXT =
  'Sent to your Mac, where the Talos app decides. It skips the restart if you stopped the agent there, or did a phone restart in the last 2 minutes. Nothing happens if the app is not running.'
export const AgentRecoverFrame = ownerFrame('agent.recover', {
  control_id: Ulid,
  action: z.string().min(1).max(40), // unknown actions are refused by the receiver
  /** update_mac and cancel_mac_update (mac-update.ts): the one version the owner means. Signed like the rest. */
  update_version: MacVersion.optional(),
  stepup_token: z.string().max(200).optional(), // old apps only: ignored and stripped, not signed
})
export const AgentRecoverResultFrame = frame('agent.recover.result', {
  control_id: Ulid,
  ok: z.boolean(),
  code: WireErrorCode.optional(),
  text: z.string().max(4000), // plain
  at: IsoTs,
})
/** The request file's name under $TALOS_APP_HOME. Its status twin, MAIN_RESTART_CHECK_FILE, is in main-restart.ts. */
export const AGENT_REQUEST_FILE = 'agent-request.json'
/** `proof.signed_b64url`'s cap, in base64url characters: a real `agent.recover` signs about 170 bytes, so this is room, not a limit. */
export const AGENT_REQUEST_SIGNED_MAX = 1024
/**
 * The owner's own signature on the phone's `agent.recover`, as the bridge checked it (inbound.ts), for the Mac app to check again itself:
 * `signed_b64url` is base64url of the exact UTF-8 bytes whose SHA-256 the signature commits to (`ownerSignedString` of the raw frame), so
 * the Mac hashes those bytes and never rebuilds them. The Mac also reads the frame back out of them (type, action, control_id, device_id,
 * ts) and compares. It stops a forged owner request from anything without a paired phone's key; it is not a wall: devices.json is
 * writable by anything running as the owner.
 */
export const AgentRequestProof = z.strictObject({
  device_id: DeviceId,
  osig: Osig,
  signed_b64url: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(AGENT_REQUEST_SIGNED_MAX),
})
export type AgentRequestProofT = z.infer<typeof AgentRequestProof>
/**
 * The file the bridge writes under $TALOS_APP_HOME for the Mac app (agent-request.json). The Mac app restarts as the owner asked only for a
 * request whose `proof` it verifies itself; any other request (none, a bad one, a session's `restart_main`) is an agent's and gets its
 * restart check first. Nothing else in the file says who asked.
 */
export const AgentRequestFile = z
  .strictObject({
    v: z.literal(1),
    control_id: Ulid,
    action: z.literal('restart'),
    ts: z.number().int().nonnegative(), // unix ms
    /** The phone's request: the owner's signature (above). None for `restart_main`. */
    proof: AgentRequestProof.optional(),
    /** restart_main from a thread's lead: that thread. None for Main's own session and for the phone. */
    by_thread: ThreadId.optional(),
    /** restart_main's `why`, plain text (agentRequestWhy), at most MAIN_RESTART_WHY_MAX. Text a session chose: the Mac never posts it as its own row. */
    why: z.string().min(1).max(80).optional(),
    /** A file from a bridge older than `proof` says `asked_by`. Read and dropped: it never proved anything. */
    asked_by: z.unknown().optional(),
  })
  .transform(({ asked_by: _legacy, ...rest }) => rest)

// ---- v2 features -------------------------------------------------------------------------
// Search and memory frames follow the Schedules rules (SCHEDULES S2.2): not durable, not consumable, never stored by
// the relay, routed by request_id to the asking socket only (core/ephemeral.ts, 30 s), `mac_offline` at once with the Mac
// offline. Reads are signed: it costs nothing and stops a relay from reading files through the bridge.

/** 1-200 characters, at most 12 whitespace-separated terms. */
const SearchQ = z
  .string()
  .min(1)
  .max(MAX_QUERY_CHARS)
  .refine((q) => q.trim().split(/\s+/).filter(Boolean).length <= MAX_QUERY_TERMS, {
    message: `at most ${MAX_QUERY_TERMS} terms`,
  })

/** bridge -> relay, every 60 s and on any change; the relay keeps the last one. No content. */
export const HealthBeatFrame = frame('health.beat', { beat: HealthBeat })

export const SearchQueryFrame = ownerFrame('search.query', {
  request_id: Ulid,
  q: SearchQ,
  filters: SearchFilters,
  sort: SearchSort,
  cursor: PageCursor.nullable(),
  limit: z.number().int().min(1).max(50),
})
/** Fit by encoded bytes like `history.page`. */
export const SearchResultsFrame = frame('search.results', {
  request_id: Ulid,
  hits: z.array(SearchHit).max(50),
  next_cursor: PageCursor.nullable(),
  total_estimate: z.number().int().min(0).max(1000),
  took_ms: z.number().int().min(0),
  index: SearchIndexState,
})

export const MemoryTreeFrame = ownerFrame('memory.tree', {
  request_id: Ulid,
  root_id: MemoryRootId.nullable(), // null = list the roots
  path: MemoryTreePath, // '' = top
  cursor: PageCursor.nullable(),
})
/** Entries: dirs first, then by name; added until the frame would pass MAX_FRAME_BYTES - 2 KiB, then `next_cursor`. */
export const MemoryListingFrame = frame('memory.listing', {
  request_id: Ulid,
  roots: z.array(MemoryRootInfo).max(20).optional(),
  root_id: MemoryRootId.optional(),
  path: MemoryTreePath.optional(),
  entries: z.array(MemoryEntry).max(20_000),
  next_cursor: PageCursor.nullable(),
})
export const MemoryReadFrame = ownerFrame('memory.read', {
  request_id: Ulid,
  root_id: MemoryRootId,
  path: MemoryPath,
  offset: z.number().int().min(0), // UTF-8 byte offset, 0 = start
})
/** Byte-fit; `text` cut on a UTF-8 code-point boundary; `links` on the first chunk only (<= 128 KiB, dropped first). */
export const MemoryFileFrame = frame('memory.file', {
  read_only: z.boolean().optional(),
  history: DocumentHistory.optional(),
  request_id: Ulid,
  root_id: MemoryRootId,
  path: MemoryPath,
  mime: z.string().max(100),
  text: z.string(),
  offset: z.number().int().min(0),
  next_offset: z.number().int().min(0).nullable(), // null = end
  size: z.number().int().min(0),
  mtime: IsoTs,
  sha256: z.string().regex(/^[0-9a-f]{64}$/), // the whole file
  links: z.array(MemoryLink).max(5000).optional(),
})
export const MemorySearchFrame = ownerFrame('memory.search', {
  request_id: Ulid,
  q: SearchQ,
  root_ids: z.array(MemoryRootId).max(20), // [] = all
  cursor: PageCursor.nullable(),
  limit: z.number().int().min(1).max(50),
})
/**
 * The play button on an agent message. Names the message, never carries text: the Mac reads its own stored copy. `fresh` is
 * true on the first ask of a tap (it forgets a remembered failure, so Retry really retries) and false on the follow-up asks
 * while the audio is being made. `again` (only to a Mac that lists SPEAK_AHEAD_FEATURE): the app could not play what the Mac made, so
 * that is thrown away and the message is made once more. Answered by `speak.result` under the same `request_id`.
 */
export const SpeakRequestFrame = ownerFrame('speak.request', {
  request_id: Ulid,
  message_id: MsgId,
  thread_id: ThreadId,
  fresh: z.boolean(),
  again: z.literal(true).optional(),
})
/**
 * `state` is 'ready' (`media` is the audio), 'working' (ask again), 'partial' (`parts` so far, ask again soon) or 'failed'
 * (`reason`, `message`). The state and reason are open strings on purpose: a newer Mac's new value must degrade one button,
 * not drop the frame. A long message is read in pieces: `parts` lists the pieces made so far, in order, each its own file;
 * `done` is false while more are coming and true on 'ready'. On 'ready' `media` is still the whole message as ONE file, so an
 * app that predates `parts` (it reads 'partial' as 'working') plays all of it. `chars` is how many characters were read,
 * `total_chars` how many the message had; `truncated` says the cap cut it. `wait_s` is how long the Mac may take before it
 * gives up (so the app's own clock outlasts it). `marks` says which line of the message is read when (`SpeakMark`): one list for
 * each of `parts`, in order, or one for `media` when there are no `parts`. A Mac that cannot tell, or an older one, sends none.
 */
export const SpeakResultFrame = frame('speak.result', {
  request_id: Ulid,
  state: z.string().min(1).max(20),
  media: AttachmentRef.optional(),
  parts: z.array(AttachmentRef).max(SPEAK_MAX_PARTS).optional(),
  marks: z
    .array(z.array(z.object({ line: z.number().int().min(0), at: z.number().min(0).max(1) })).max(SPEAK_MAX_MARKS))
    .max(SPEAK_MAX_PARTS)
    .optional(),
  done: z.boolean().optional(),
  reason: z.string().min(1).max(40).optional(),
  message: z.string().max(300).optional(),
  chars: z.number().int().min(0).optional(),
  total_chars: z.number().int().min(0).optional(),
  truncated: z.boolean().optional(),
  wait_s: z.number().int().min(0).max(3600).optional(),
})

/**
 * The folder picker: the app asks which FOLDERS are inside `path` (an absolute path on the Mac, under the owner's home), or
 * with `path: null` only where home and the agent folder are. Names only, never files or contents (src/folders.ts).
 * Answered by `fs.listing` under the same `request_id`; a refusal is the one fixed `error{ref}`.
 */
export const FsListFrame = ownerFrame('fs.list', {
  request_id: Ulid,
  path: FsListPath,
  hidden: z.boolean(), // true = dot-folders too
})
/**
 * `entries`: folder names, sorted, at most FOLDER_LIST_MAX; `more` counts the rest. `path` and `parent` are echoed for the
 * listed folder (absent when the ask had no path). `home` and `agent_dir` are absolute paths the app shows as ~/… .
 */
export const FsListingFrame = frame('fs.listing', {
  request_id: Ulid,
  home: z.string().max(FOLDER_PATH_MAX),
  agent_dir: z.string().max(FOLDER_PATH_MAX).optional(),
  path: z.string().max(FOLDER_PATH_MAX).optional(),
  parent: z.string().max(FOLDER_PATH_MAX).nullable().optional(),
  /** With no path asked: this Mac copies files into a new project's folder (HANDOVER_FILES_KEY). Here, as a hello's features are full. */
  brings_files: z.boolean().optional(),
  entries: z.array(FsEntry).max(FOLDER_LIST_MAX),
  more: z.number().int().min(0),
})

/**
 * The Files pane (src/files.ts): what is inside `path`, a path INSIDE the thread's folder ('' = the folder itself). The Mac
 * picks the folder from the thread, never from the app. Answered by `files.listing` under the same `request_id`; a refusal
 * is the one fixed `error{ref}`.
 */
export const FilesListFrame = ownerFrame('files.list', {
  request_id: Ulid,
  thread_id: ThreadId,
  path: FilesPath,
})
/** `entries`: folders first, then files, by name; at most FILES_LIST_MAX, `more` counts the rest. `root` is the folder, for display. */
export const FilesListingFrame = frame('files.listing', {
  request_id: Ulid,
  thread_id: ThreadId,
  root: z.string().max(4096),
  path: FilesPath,
  entries: z.array(FilesEntry).max(FILES_LIST_MAX),
  more: z.number().int().min(0),
  /** A very large folder: only part of it was looked at, and `more` does not count the rest. */
  partial: z.boolean().optional(),
})
/** One file of the thread's folder, from `offset` (UTF-8 bytes; 0 = start). Answered by `files.file`. */
export const FilesReadFrame = ownerFrame('files.read', {
  request_id: Ulid,
  thread_id: ThreadId,
  path: FilesPath,
  offset: z.number().int().min(0),
})
/**
 * `kind` text: `text` from `offset`, cut on a code-point boundary, `next_offset` null at the end (or at FILES_TEXT_MAX, with
 * `truncated`). image, pdf or office: `media`, the file uploaded as an attachment. zip: `entries`, what is inside it (names only), `more` counts
 * those not listed. binary: neither (`message` says why). `kind` is an open
 * string: a kind the app does not know shows as binary.
 */
export const FilesFileFrame = frame('files.file', {
  read_only: z.boolean().optional(),
  history: DocumentHistory.optional(),
  request_id: Ulid,
  thread_id: ThreadId,
  path: FilesPath,
  kind: z.union([z.enum(FILES_KINDS), z.string().min(1).max(20)]),
  size: z.number().int().min(0),
  mtime: IsoTs,
  text: z.string().optional(),
  offset: z.number().int().min(0).optional(),
  next_offset: z.number().int().min(0).nullable().optional(),
  truncated: z.boolean(),
  media: AttachmentRef.optional(),
  entries: z.array(FilesZipEntry).max(FILES_ZIP_ENTRIES_MAX).optional(),
  more: z.number().int().min(0).optional(),
  message: z.string().max(300).optional(),
})

/**
 * The bug reporter asks the Mac for what only the Mac knows: its own versions, the recent errors it has filed, and the tail of
 * its log, already cleaned by the same redaction `talos-app report` uses. A signed owner read, answered by `bug.context_result`
 * under the same `request_id`. Nothing is stored; the text comes back cleaned or not at all.
 */
export const BugContextFrame = ownerFrame('bug.context', {
  request_id: Ulid,
  lines: z.number().int().min(1).max(BUG_REPORT_LIMITS.logLines),
})
export const BugContextResultFrame = frame('bug.context_result', {
  request_id: Ulid,
  bridge_version: z.string().max(40),
  /** Null when Claude Code has not reported its version to the bridge. */
  claude_code: z.string().max(40).nullable(),
  recent_errors: z.array(z.string().max(BUG_REPORT_LIMITS.errorChars)).max(BUG_REPORT_LIMITS.errors),
  logs: z.string().max(BUG_REPORT_LIMITS.logChars),
})

export const MemoryResultsFrame = frame('memory.results', {
  request_id: Ulid,
  hits: z.array(MemoryHit).max(50),
  next_cursor: PageCursor.nullable(),
  index: SearchIndexState,
})

/**
 * relay -> bridge, durable and CONSUMABLE: a share from a Shortcut token. The relay built `message` (author
 * owner, via share, thread inbox, `text` = the note or empty, `share_content`, attachments) and already stored it; the
 * bridge writes it to history.sqlite, files it, and notifies it as `trust=external`.
 */
export const ShareItemFrame = frame('share.item', {
  share_id: Ulid,
  token_id: ShareTokenId,
  token_label: z.string().min(1).max(40),
  message: Message,
})

/**
 * relay -> bridge, durable and CONSUMABLE: a problem report (docs/ERRORS.md). The relay checked the session, the size
 * and the rate; the Mac scrubs it again, files it and answers `consumed` only after the file is on disk. Held back by
 * the relay until the Mac's hello lists `problems/1`.
 */
/**
 * relay -> bridge, durable and CONSUMABLE: a message another install of the owner sent to this one (linked agents). The relay
 * checked the Standard Webhooks signature, the body (`PeerMessage`), the id and the daily cap. `peer` is the CONNECTION's
 * configured name: that is who sent it, whatever `msg.from` claims. `msg.chain` and `msg.from_peer_task` are the sender's
 * claims and nothing more; the Mac computes its own. Not a hook event: no inbox row, no card, no push, no digest.
 * A revoke (the peer deleted on the relay) recalls only frames the Mac has not taken; one it already has (delivered, not yet
 * consumed) stays, so the bridge must still drop a message whose `conn_id` it no longer has.
 */
export const PeerMessageFrame = frame('peer.message', {
  conn_id: ConnId,
  peer: PeerName,
  msg: PeerMessage,
  received_at: IsoTs,
})

export const ProblemItemFrame = frame('problem.item', { problem: Problem })

// ---- MCP apps (connector apps as live widgets) ------------------------------------------------------------------------
// Additive: no existing frame changed shape. `app.request` is signed by a pinned device (it proves "came through the
// owner's device", not "the owner meant it": the content is third-party code's, so the bridge treats every resulting
// notification as external). Neither request nor response is stored or replayed; `app.update` is durable.

const AppToolArguments = z.record(z.string(), z.unknown()).refine(jcsAtMost(APP_TOOL_INPUT_MAX), 'arguments too large')

export const AppRequestToolsCallFrame = ownerFrame('app.request', {
  thread_id: ThreadId,
  view_id: ViewId,
  request_id: AppRequestId,
  method: z.literal('tools/call'),
  tool_name: z.string().min(1).max(128), // the raw MCP tool name, never `mcp__server__tool`
  arguments: AppToolArguments,
  user_gesture: z.boolean(),
})
export const AppRequestUiMessageFrame = ownerFrame('app.request', {
  thread_id: ThreadId,
  view_id: ViewId,
  request_id: AppRequestId,
  method: z.literal('ui/message'),
  text: z.string().min(1).max(APP_MESSAGE_TEXT_MAX),
  user_gesture: z.boolean(),
  /** The owner tapped Send on a Talos chip showing this text. Part of the signed frame; without it the bridge refuses. */
  owner_confirmed: z.boolean().optional(),
})
export const AppRequestFrame = z.discriminatedUnion('method', [AppRequestToolsCallFrame, AppRequestUiMessageFrame])

export const AppResponseFrame = frame('app.response', {
  view_id: ViewId,
  request_id: AppRequestId,
  state: z.enum(['pending_card', 'done', 'failed']),
  card_id: CardId.optional(),
  result: McpCallToolResult.refine(jcsAtMost(APP_TOOL_RESULT_MAX), 'result too large').optional(),
  result_media: AttachmentRef.optional(),
  error: z.object({ code: AppErrorCode, message: z.string().max(200) }).optional(),
})
  .refine((f) => f.state !== 'failed' || f.error !== undefined, { message: 'failed needs error', path: ['error'] })
  .refine((f) => f.state !== 'pending_card' || f.card_id !== undefined, {
    message: 'pending_card needs card_id',
    path: ['card_id'],
  })
  .refine((f) => f.state === 'failed' || f.error === undefined, {
    message: 'only failed carries error',
    path: ['error'],
  })
  .refine((f) => f.result === undefined || f.result_media === undefined, {
    message: 'result or result_media, not both',
    path: ['result'],
  })

export const AppUpdateFrame = frame('app.update', {
  view_id: ViewId,
  thread_id: ThreadId,
  state: z.enum(['superseded', 'closed', 'revoked']),
  reason: z.string().max(200).optional(),
})

/** Which answer each signed read expects (core/ephemeral.ts drops any other type for that request_id). */
export const V2_READ_RESPONSE_FOR = {
  'search.query': 'search.results',
  'memory.tree': 'memory.listing',
  'memory.read': 'memory.file',
  'memory.search': 'memory.results',
  'memory.graph': 'memory.graph_result',
  'readiness.request': 'readiness.response',
  mcp_sign_in_start: 'mcp_sign_in_started',
  mcp_sign_in_complete: 'mcp_sign_in_completed',
  'thread.trace.request': 'thread.trace.response',
  'speak.request': 'speak.result',
  'fs.list': 'fs.listing',
  'files.list': 'files.listing',
  'files.read': 'files.file',
  'bug.context': 'bug.context_result',
  'agents_md.read': 'agents_md.file',
  'agents_md.write': 'agents_md.file',
  'files.put': 'files.put_result',
  'files.folder': 'files.folder_result',
  'files.sent': 'files.sent_list',
  'voice.local': 'voice.local_result',
  handsfree: 'handsfree.result',
  'memory.folders': 'memory.folders_result',
  'memory.roots_set': 'memory.folders_result',
  'nyx.read': 'nyx.read_result',
  'agent.signin': 'agent.signin_result',
  'mcp_added.request': 'mcp_added.result',
  'waiting.request': 'waiting.result',
  'widget.request': 'widget.result',
  'secret.give': 'secret.result',
  'secret.keys': 'secret.keys_result',
} as const satisfies Record<(typeof V2_READ_OWNER_FRAME_TYPES)[number], (typeof V2_READ_RESPONSE_FRAME_TYPES)[number]>

// ---- registry ---------------------------------------------------------------------------------------------------

/** Every frame schema keyed by `type`. `hello` has two shapes, split by `role`. */
export const frameSchemas = {
  challenge: ChallengeFrame,
  hello: z.union([HelloBridgeFrame, HelloAppFrame]),
  ready: ReadyFrame,
  ping: PingFrame,
  pong: PongFrame,
  ack: AckFrame,
  'replay.request': ReplayRequestFrame,
  error: ErrorFrame,
  // A signed transcript can carry words only. In particular it cannot double as a Run tap.
  message: MessageFrame.refine(
    (f) =>
      !f.handsfree ||
      (!!f.text.trim() &&
        !f.intent &&
        !f.run_block &&
        !f.run_where &&
        !f.reply_to &&
        !f.refs &&
        !f.share_content &&
        !f.attachments.length),
  ),
  'message.stored': MessageStoredFrame,
  transcript: TranscriptFrame,
  reply: ReplyFrame,
  receipt: ReceiptFrame,
  status: StatusFrame,
  presence: PresenceFrame,
  'card.create': CardCreateFrame,
  'card.resolve': CardResolveFrame,
  'card.update': CardUpdateFrame,
  'card.code': CardCodeFrame,
  'hook.event': HookEventFrame,
  'hook.digest': HookDigestFrame,
  'inbox.item': InboxItemFrame,
  'inbox.update': InboxUpdateFrame,
  'thread.upsert': ThreadUpsertFrame,
  'thread.archive': ThreadArchiveFrame,
  'thread.read': ThreadReadFrame,
  'thread.unread': ThreadUnreadFrame,
  'thread.done': ThreadDoneFrame,
  'thread.warm': ThreadWarmFrame,
  'thread.sleep': ThreadSleepFrame,
  'config.sync': ConfigSyncFrame,
  'config.patch': ConfigPatchFrame,
  'catchup.batch': CatchupBatchFrame,
  'catchup.reset': CatchupResetFrame,
  'catchup.request': CatchupRequestFrame,
  'catchup.summary': CatchupSummaryFrame,
  'catchup.snapshot': CatchupSnapshotFrame,
  'history.request': HistoryRequestFrame,
  'history.page': HistoryPageFrame,
  'media.fetch': MediaFetchFrame,
  'media.ready': MediaReadyFrame,
  visibility: VisibilityFrame,
  'device.enrolled': DeviceEnrolledFrame,
  'device.pinned': DevicePinnedFrame,
  'device.revoked': DeviceRevokedFrame,
  'attest.request': AttestRequestFrame,
  'attest.response': AttestResponseFrame,
  'schedules.list': SchedulesListFrame,
  'schedules.snapshot': SchedulesSnapshotFrame,
  'schedule.get': ScheduleGetFrame,
  'schedule.detail': ScheduleDetailFrame,
  'schedule.patch': SchedulePatchFrame,
  'schedule.run_now': ScheduleRunNowFrame,
  'schedule.control': ScheduleControlFrame,
  'schedule.status': ScheduleStatusFrame,
  'heartbeat.test': HeartbeatTestFrame,
  'heartbeat.test_result': HeartbeatTestResultFrame,
  'session.state': SessionStateFrame,
  'session.inventory': SessionInventoryFrame,
  'session.thread_inventory': SessionThreadInventoryFrame,
  'session.inventory_same': SessionInventorySameFrame,
  'session.control': SessionControlFrame,
  'session.control.result': SessionControlResultFrame,
  'session.list': SessionListFrame,
  'session.spawn': SessionSpawnFrame,
  'thread.session.control': ThreadSessionControlFrame,
  'agent.recover': AgentRecoverFrame,
  'agent.recover.result': AgentRecoverResultFrame,
  'plugin.add.request': PluginAddRequestFrame,
  'plugin.add.result': PluginAddResultFrame,
  'quiet.lines': QuietLinesFrame,
  'reply.partial': ReplyPartialFrame,
  'reply.open': ReplyOpenFrame,
  'secret.give': SecretGiveFrame,
  'secret.result': SecretResultFrame,
  'secret.keys': SecretKeysFrame,
  'secret.keys_result': SecretKeysResultFrame,
  'turn.push': TurnPushFrame,
  'follow.state': FollowStateFrame,
  'workers.status': WorkersStatusFrame,
  'session.agents': SessionAgentsFrame,
  'session.mcp_servers': SessionMcpServersFrame,
  'health.beat': HealthBeatFrame,
  'search.query': SearchQueryFrame,
  'search.results': SearchResultsFrame,
  'memory.tree': MemoryTreeFrame,
  'memory.listing': MemoryListingFrame,
  'memory.read': MemoryReadFrame,
  'memory.file': MemoryFileFrame,
  'memory.search': MemorySearchFrame,
  'memory.results': MemoryResultsFrame,
  'memory.graph': MemoryGraphFrame,
  'memory.graph_result': MemoryGraphResultFrame,
  'readiness.request': ReadinessRequestFrame,
  'readiness.response': ReadinessResponseFrame,
  mcp_sign_in_start: McpSignInStartFrame,
  mcp_sign_in_started: McpSignInStartedFrame,
  mcp_sign_in_complete: McpSignInCompleteFrame,
  mcp_sign_in_completed: McpSignInCompletedFrame,
  'thread.trace.request': ThreadTraceRequestFrame,
  'thread.trace.response': ThreadTraceResponseFrame,
  'speak.request': SpeakRequestFrame,
  'speak.result': SpeakResultFrame,
  'fs.list': FsListFrame,
  'fs.listing': FsListingFrame,
  'files.list': FilesListFrame,
  'files.listing': FilesListingFrame,
  'files.read': FilesReadFrame,
  'files.file': FilesFileFrame,
  'bug.context': BugContextFrame,
  'bug.context_result': BugContextResultFrame,
  'agents_md.read': AgentsMdReadFrame,
  'agents_md.write': AgentsMdWriteFrame,
  'agents_md.file': AgentsMdFileFrame,
  'files.put': FilesPutFrame,
  'files.put_result': FilesPutResultFrame,
  'files.folder': FilesFolderFrame,
  'files.folder_result': FilesFolderResultFrame,
  'files.sent': FilesSentFrame,
  'nyx.connect': NyxConnectFrame,
  'nyx.callback': NyxCallbackFrame,
  'nyx.read': NyxReadFrame,
  'nyx.read_result': NyxReadResultFrame,
  'agent.signin': AgentSignInFrame,
  'agent.signin_result': AgentSignInResultFrame,
  'memory.folders': MemoryFoldersFrame,
  'memory.roots_set': MemoryRootsSetFrame,
  'memory.folders_result': MemoryFoldersResultFrame,
  'waiting.request': WaitingRequestFrame,
  'waiting.result': WaitingResultFrame,
  'widget.request': WidgetRequestFrame,
  'widget.result': WidgetResultFrame,
  'widget.state': WidgetStateFrame,
  'widget.ticks': WidgetTicksFrame,
  'mcp_added.request': McpAddedRequestFrame,
  'mcp_added.result': McpAddedResultFrame,
  'files.sent_list': FilesSentListFrame,
  'voice.local': VoiceLocalFrame,
  'voice.local_result': VoiceLocalResultFrame,
  handsfree: HandsfreeFrame,
  'handsfree.result': HandsfreeResultFrame,
  'share.item': ShareItemFrame,
  'problem.item': ProblemItemFrame,
  'peer.message': PeerMessageFrame,
  'native.act': NativeActWire,
  'app.request': AppRequestFrame,
  'app.response': AppResponseFrame,
  'app.update': AppUpdateFrame,
  'term.open': TermOpenFrame,
  'term.resume': TermResumeFrame,
  'term.close': TermCloseFrame,
  'term.input': TermInputFrame,
  'term.resize': TermResizeFrame,
  'term.input_ack': TermInputAckFrame,
  'term.ack': TermAckFrame,
  'term.opened': TermOpenedFrame,
  'term.key': TermKeyFrame,
  'term.out': TermOutFrame,
  'term.closed': TermClosedFrame,
  'browser.open': BrowserOpenFrame,
  'browser.close': BrowserCloseFrame,
  'browser.frame': BrowserFrameFrame,
  'browser.ack': BrowserAckFrame,
  'browser.tabs': BrowserTabsFrame,
  'browser.install': BrowserInstallFrame,
  'browser.input': BrowserInputFrame,
  'browser.closed': BrowserClosedFrame,
} as const

export type FrameType = keyof typeof frameSchemas
export const FRAME_TYPES = Object.keys(frameSchemas) as FrameType[]
export type FrameOf<T extends FrameType> = z.infer<(typeof frameSchemas)[T]>
export type Frame = { [K in FrameType]: FrameOf<K> }[FrameType]

/** The highest event number a frame from the relay tells a Mac about, or 0: what `hello.seen_seq` is counted from. */
export function seqSeenIn(frame: Frame): number {
  const own =
    frame.type === 'ready' || frame.type === 'ping' || frame.type === 'pong'
      ? frame.server_seq
      : frame.type === 'ack'
        ? frame.seq
        : 0
  return Math.max(0, frame.relay?.seq ?? 0, own ?? 0)
}

export function isFrameFor(direction: Direction, frame: { type: string }): boolean {
  return (DIRECTION_TYPES[direction] as readonly string[]).includes(frame.type)
}

export type ParseResult = { ok: true; frame: Frame } | { ok: false; code: 'bad_frame' | 'too_large'; message: string }

/** Parse one already-JSON-decoded frame. Unknown `type` is `bad_frame`, never a throw. */
export function parseFrame(input: unknown, opts: { direction?: Direction } = {}): ParseResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, code: 'bad_frame', message: 'frame must be a JSON object' }
  }
  const type = (input as { type?: unknown }).type
  if (typeof type !== 'string' || !Object.hasOwn(frameSchemas, type)) {
    return { ok: false, code: 'bad_frame', message: 'unknown frame type' }
  }
  if (opts.direction && !isFrameFor(opts.direction, { type })) {
    return { ok: false, code: 'bad_frame', message: `frame type not allowed in ${opts.direction}` }
  }
  const schema = frameSchemas[type as FrameType] as z.ZodType
  const res = schema.safeParse(input)
  if (!res.success) {
    const first = res.error.issues[0]
    const where = first?.path.join('.') || '(root)'
    return { ok: false, code: 'bad_frame', message: `invalid ${type} frame at ${where}` }
  }
  return { ok: true, frame: res.data as Frame }
}

/** Size check + JSON decode + parseFrame for a WebSocket text message. */
export function parseFrameText(
  text: string,
  opts: { authenticated: boolean; direction?: Direction },
): ParseResult & { raw?: unknown } {
  const limit = opts.authenticated ? MAX_FRAME_BYTES : MAX_FRAME_BYTES_UNAUTH
  if (new TextEncoder().encode(text).length > limit) {
    return { ok: false, code: 'too_large', message: 'frame too large' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, code: 'bad_frame', message: 'not valid JSON' }
  }
  const res = parseFrame(raw, opts.direction ? { direction: opts.direction } : {})
  return { ...res, raw }
}
