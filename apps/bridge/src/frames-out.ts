// Builders for frames the bridge sends. Every one is parsed by the protocol schema in tests (contract: "every frame a
// component emits parses with parseFrame and matches its direction union").
import {
  type AgentsSnapshotT,
  type AppErrorCodeT,
  type CardT,
  clipUnits,
  type ErrorCodeT,
  type FollowRowT,
  type Frame,
  type McpServerEntryT,
  type MessageT,
  newUlid,
  SESSION_SUPPORTED_MODELS_FEATURE,
  SESSION_TURN_THREAD_FEATURE,
  type SessionInventoryT,
  type SessionStateT,
  type ThreadT,
  TurnPushFrame,
  type V2_READ_RESPONSE_FRAME_TYPES,
  wireSessionState,
  withLegacyMirror,
} from '@talos-app/protocol'

type Of<T extends Frame['type']> = Extract<Frame, { type: T }>
const env = (now: number) => ({ v: 1 as const, id: newUlid(), ts: new Date(now).toISOString() })

export const workersStatusFrame = (now: number, status: Of<'workers.status'>['status']): Of<'workers.status'> => ({
  ...env(now),
  type: 'workers.status',
  status,
})

export const replyFrame = (
  now: number,
  message: MessageT,
  extra: {
    silent?: boolean
    settings_changed?: boolean
    sent_always_allowed?: boolean
    /** The fixed notice that a shell was opened from this device (term/wiring.ts): the relay pushes it to every other device, through quiet hours. */
    shell_opened?: string
  } = {},
): Of<'reply'> => ({
  ...env(now),
  type: 'reply',
  message,
  ...(extra.silent ? { silent: true } : {}),
  ...(extra.settings_changed ? { settings_changed: true as const } : {}),
  ...(extra.sent_always_allowed ? { sent_always_allowed: true as const } : {}),
  ...(extra.shell_opened ? { shell_opened: { device_id: extra.shell_opened } } : {}),
})

/** A dedicated thread's one push at its agent's turn end (protocol turn-push.ts; router/turn-push.ts). */
export const turnPushFrame = (
  now: number,
  thread_id: string,
  text: string,
  outcome: 'done' | 'needs_you' | 'failed' | undefined,
): Of<'turn.push'> => ({
  ...env(now),
  type: 'turn.push',
  thread_id,
  text: clipUnits(text, TurnPushFrame.shape.text.maxLength ?? Infinity),
  ...(outcome ? { outcome } : {}),
})

/** Each thread's state for the Lock Screen box (protocol follow.ts; router/follow-publisher.ts): ids and four state words only. */
export const followStateFrame = (now: number, n: number, rows: FollowRowT[]): Of<'follow.state'> => ({
  ...env(now),
  type: 'follow.state',
  n,
  rows,
})

/** A `peer link` card's pairing code, once, to the app socket that approved the card (`ref` is the id of its card.resolve). Never durable. */
export const cardCodeFrame = (now: number, a: { ref: string; card_id: string; code: string }): Of<'card.code'> => ({
  ...env(now),
  type: 'card.code',
  ref: a.ref,
  card_id: a.card_id,
  code: a.code,
})

export const ackFrame = (now: number, ref: string, stage: 'delivered' | 'consumed'): Of<'ack'> => ({
  ...env(now),
  type: 'ack',
  ref,
  stage,
})

/** Asks the relay to send these undelivered or unconsumed frames again (at most 200 ids; the relay ignores ids it no longer has). */
export const replayRequestFrame = (now: number, ids: string[]): Of<'replay.request'> => ({
  ...env(now),
  type: 'replay.request',
  ids,
})

export const errorFrame = (
  now: number,
  code: Of<'error'>['code'],
  message: string,
  ref?: string,
  fields?: Array<{ path: string; message: string }>,
  /** Not a refusal: the message `ref` waits on the relay for its device to be paired. */
  waiting = false,
): Of<'error'> => ({
  ...env(now),
  type: 'error',
  code,
  message: message.slice(0, 500),
  ...(ref ? { ref } : {}),
  ...(fields?.length
    ? { fields: fields.slice(0, 20).map((f) => ({ path: f.path.slice(0, 80), message: f.message.slice(0, 200) })) }
    : {}),
  ...(waiting ? { waiting } : {}),
})

/** The last lines of a quiet pane, for the app only (protocol quiet-lines.ts): ephemeral, never queued or stored. `lines` are already sanitized. */
export const quietLinesFrame = (
  now: number,
  messageId: string,
  threadId: string,
  lines: string[],
): Of<'quiet.lines'> => ({
  ...env(now),
  type: 'quiet.lines',
  message_id: messageId,
  thread_id: threadId,
  lines,
})

export const receiptFrame = (
  now: number,
  messageId: string,
  state: 'waiting' | 'delivered' | 'seen',
): Of<'receipt'> => ({
  ...env(now),
  type: 'receipt',
  message_id: messageId,
  state,
})

export const statusFrame = (
  now: number,
  threadId: string,
  state: 'idle' | 'working' | 'needs_you',
  label?: string,
): Of<'status'> => ({
  ...env(now),
  type: 'status',
  thread_id: threadId,
  state,
  since: new Date(now).toISOString(),
  ...(label ? { label } : {}),
})

export const cardCreateFrame = (now: number, card: CardT): Of<'card.create'> => ({
  ...env(now),
  type: 'card.create',
  card,
})

export const cardUpdateFrame = (
  now: number,
  a: {
    card_id: string
    state: CardT['state']
    resolution?: CardT['resolution']
    result?: CardT['result']
    reason?: string
    explain?: CardT['explain']
  },
): Of<'card.update'> => ({
  ...env(now),
  type: 'card.update',
  card_id: a.card_id,
  state: a.state,
  ...(a.resolution ? { resolution: a.resolution } : {}),
  ...(a.result ? { result: a.result } : {}),
  ...(a.reason ? { reason: a.reason } : {}),
  ...(a.explain ? { explain: a.explain } : {}),
})

export const threadUpsertFrame = (now: number, thread: ThreadT): Of<'thread.upsert'> => ({
  ...env(now),
  type: 'thread.upsert',
  thread,
})
export const threadArchiveFrame = (now: number, thread_id: string): Of<'thread.archive'> => ({
  ...env(now),
  type: 'thread.archive',
  thread_id,
})

export const configSyncFrame = (
  now: number,
  config: Of<'config.sync'>['config'],
  applied?: string,
): Of<'config.sync'> => ({
  ...env(now),
  type: 'config.sync',
  // `deleted_threads` is always there (an empty list when none): an app offers Delete only when the Mac sent it, and a Mac from
  // before deleting never does (docs/THREADS.md "Limit and Delete")
  config: withLegacyMirror({ ...config, deleted_threads: config.deleted_threads ?? [] }), // R1-1: an older app/relay requires a top-level mirror; drop after the next release
  rev: config.rev,
  ...(applied ? { applied } : {}),
})

export const inboxUpdateFrame = (
  now: number,
  a: { event_id: string; state?: 'done' | 'new'; priority?: 'high' | 'normal' | 'low'; agent_summary?: string },
): Of<'inbox.update'> => ({ ...env(now), type: 'inbox.update', ...a })

export const devicePinnedFrame = (
  now: number,
  deviceId: string,
  ok: boolean,
  reason?: Of<'device.pinned'>['reason'],
  again?: boolean,
): Of<'device.pinned'> => ({
  ...env(now),
  type: 'device.pinned',
  device_id: deviceId,
  ok,
  ...(reason ? { reason } : {}),
  ...(again ? { again: true as const } : {}),
})

export const historyPageFrame = (
  now: number,
  a: {
    request_id: string
    thread_id: string
    messages: MessageT[]
    has_more: boolean
    has_newer?: boolean
    anchor_id?: string
  },
): Of<'history.page'> => ({ ...env(now), type: 'history.page', ...a })

/** Which lists there are, and the one that changed, and the next schedules (widgets/service.ts). */
export const widgetStateFrame = (
  now: number,
  news: Pick<Of<'widget.state'>, 'ids' | 'widget' | 'runs'>,
): Of<'widget.state'> => ({ ...env(now), type: 'widget.state', ...news })

/** The answers to the signed v2 reads: routed by request_id, never stored. */
type ReadAnswer = (typeof V2_READ_RESPONSE_FRAME_TYPES)[number]
export const readAnswerFrame = <T extends ReadAnswer>(
  now: number,
  type: T,
  requestId: string,
  body: Omit<Of<T>, 'v' | 'id' | 'ts' | 'type' | 'relay' | 'request_id'>,
): Of<T> => ({ ...env(now), type, request_id: requestId, ...body }) as unknown as Of<T>

/** C2.5: what the mod reported, relayed to the app (ephemeral: the relay keeps the last one for `ready`). */
/** Capabilities limited to SESSION_CAPABILITIES_V1: an older app or relay refuses a state with one it doesn't know. */
/**
 * `turn_thread_id` goes only to a relay that lists SESSION_TURN_THREAD_FEATURE (`relayFeatures` = its last `ready.features`): an older
 * relay or app reads the state strictly and would refuse the whole of it, busy and Stop included.
 */
export const sessionStateFrame = (
  now: number,
  state: SessionStateT,
  relayFeatures: readonly string[],
): Of<'session.state'> => {
  const wire = wireSessionState(state)
  const { turn_thread_id: _thread, ...rest } = wire
  return {
    ...env(now),
    type: 'session.state',
    state: relayFeatures.includes(SESSION_TURN_THREAD_FEATURE) ? wire : rest,
  }
}
/** docs/SUBAGENTS.md: the agents panel snapshot (ephemeral; already trimmed under AGENT_LIMITS.frameBytes). */
export const sessionAgentsFrame = (now: number, agents: AgentsSnapshotT): Of<'session.agents'> => ({
  ...env(now),
  type: 'session.agents',
  agents,
})
/** SDK Main's tool servers (the SDK's own list; ephemeral). */
export const sessionMcpServersFrame = (now: number, servers: McpServerEntryT[]): Of<'session.mcp_servers'> => ({
  ...env(now),
  type: 'session.mcp_servers',
  servers,
  at: new Date(now).toISOString(),
})
/**
 * An inventory as this relay reads it: `supported_models` only for one that lists SESSION_SUPPORTED_MODELS_FEATURE, and never a model's
 * `line` (an older one refuses the whole list).
 */
export function wireInventory(inventory: SessionInventoryT, relayFeatures: readonly string[]): SessionInventoryT {
  const { supported_models: models, ...rest } = inventory
  if (!models || !relayFeatures.includes(SESSION_SUPPORTED_MODELS_FEATURE)) return rest
  return { ...rest, supported_models: models.map(({ line: _line, ...m }) => m) }
}
/** What of a list decides whether it is the one already sent: all but the time it is sent at. */
export const inventoryKey = (inventory: SessionInventoryT): string => JSON.stringify({ ...inventory, at: '' })
/** The lists sent whole in the frames of these ids still hold (SESSION_INVENTORY_SAME_FEATURE): only to a relay that lists the feature. */
export const sessionInventorySameFrame = (
  now: number,
  same: { main: string } | { threads: string[] },
): Of<'session.inventory_same'> => ({ ...env(now), type: 'session.inventory_same', ...same })
export const sessionInventoryFrame = (now: number, inventory: SessionInventoryT): Of<'session.inventory'> => ({
  ...env(now),
  type: 'session.inventory',
  inventory,
})

/** One SDK thread's own `/` list (SESSION_THREAD_COMMANDS_FEATURE): the caller sends it only to a relay that lists the feature. */
export const sessionThreadInventoryFrame = (
  now: number,
  threadId: string,
  inventory: SessionInventoryT,
): Of<'session.thread_inventory'> => ({
  ...env(now),
  type: 'session.thread_inventory',
  thread_id: threadId,
  inventory,
})

/** The reply being written, as far as it is (REPLY_PARTIAL_FEATURE): the caller sends it only to a relay that lists the feature. */
export const replyPartialFrame = (
  now: number,
  r: { thread: string; key: string; text: string; state: 'writing' | 'gone'; onto?: string; pieces?: boolean },
): Of<'reply.partial'> => ({
  ...env(now),
  type: 'reply.partial',
  thread_id: r.thread,
  key: r.key,
  text: r.text,
  state: r.state,
  ...(r.onto ? { onto: r.onto } : {}),
  ...(r.pieces ? { pieces: true as const } : {}),
})

/** C2.5: the outcome of a `session.control` (durable; a replayed control gets the stored one back). */
export const sessionControlResultFrame = (
  now: number,
  r: { control_id: string; ok: boolean; code?: ErrorCodeT; text: string },
): Of<'session.control.result'> => ({
  ...env(now),
  type: 'session.control.result',
  control_id: r.control_id,
  ok: r.ok,
  ...(r.code ? { code: r.code } : {}),
  text: r.text,
  at: new Date(now).toISOString(),
})

// ---- Schedules (docs/SCHEDULES.md S2.2): none of these is durable; the relay never stores or buffers them. -------

/** ack{ref} with no seq and no stage (the relay forwards it to the sending socket). */
export const scheduleAckFrame = (now: number, ref: string): Of<'ack'> => ({ ...env(now), type: 'ack', ref })

export const schedulesSnapshotFrame = (
  now: number,
  requestId: string,
  snapshot: Of<'schedules.snapshot'>['snapshot'],
): Of<'schedules.snapshot'> => ({ ...env(now), type: 'schedules.snapshot', request_id: requestId, snapshot })

export const scheduleDetailFrame = (
  now: number,
  requestId: string,
  detail: Of<'schedule.detail'>['detail'],
  report: Of<'schedule.detail'>['report'],
): Of<'schedule.detail'> => ({ ...env(now), type: 'schedule.detail', request_id: requestId, detail, report })

export const scheduleStatusFrame = (
  now: number,
  a: Pick<Of<'schedule.status'>, 'health' | 'changed' | 'removed' | 'alert'>,
): Of<'schedule.status'> => ({ ...env(now), type: 'schedule.status', ...a })

// ---- MCP apps (MCP-APPS-SPEC M3.4) ------------------------------------------------------------------------------------

export const appResponseFrame = (
  now: number,
  r: {
    view_id: string
    request_id: string
    state: 'pending_card' | 'done' | 'failed'
    card_id?: string
    result?: Of<'app.response'>['result']
    result_media?: Of<'app.response'>['result_media']
    error?: { code: AppErrorCodeT; message: string }
  },
): Of<'app.response'> =>
  ({
    ...env(now),
    type: 'app.response',
    view_id: r.view_id,
    request_id: r.request_id,
    state: r.state,
    ...(r.card_id ? { card_id: r.card_id } : {}),
    ...(r.result ? { result: r.result } : {}),
    ...(r.result_media ? { result_media: r.result_media } : {}),
    ...(r.error ? { error: { code: r.error.code, message: r.error.message.slice(0, 200) } } : {}),
  }) as Of<'app.response'>

export const appUpdateFrame = (
  now: number,
  u: { view_id: string; thread_id: string; state: 'superseded' | 'closed' | 'revoked'; reason?: string },
): Of<'app.update'> => ({
  ...env(now),
  type: 'app.update',
  view_id: u.view_id,
  thread_id: u.thread_id,
  state: u.state,
  ...(u.reason ? { reason: u.reason.slice(0, 200) } : {}),
})

/** The answer to a `heartbeat.test` (docs/HEARTBEAT.md "In the app"). The relay routes it to the asking socket by request_id. */
export const heartbeatTestResultFrame = (
  now: number,
  requestId: string,
  result: Record<string, unknown>,
): Of<'heartbeat.test_result'> => ({ ...env(now), type: 'heartbeat.test_result', request_id: requestId, result })
