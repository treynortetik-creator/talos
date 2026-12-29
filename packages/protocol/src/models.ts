import { z } from 'zod'
import { APP_TOOL_INPUT_MAX, APP_TOOL_RESULT_MAX, AppCsp, jcsAtMost, McpCallToolResult } from './apps.ts'
import {
  CardId,
  ConnId,
  DeviceId,
  EventId,
  HttpsUrl,
  IntegrationId,
  IsoTs,
  MediaId,
  MsgId,
  ThreadId,
  ViewId,
  VoiceId,
} from './ids.ts'
import { MainState } from './main-state.ts'
import { MessageRef } from './memory.ts'
import { MessageChoices } from './message-choices.ts'
import { PageRef } from './org-pages.ts'
import { PermissionExplain } from './permission-explain.ts'
import { CardSeen } from './permission-seen.ts'
import { ThreadPluginList } from './plugin-name.ts'
import { ShareContent } from './share.ts'
import { ReplyTo } from './slack-reply.ts'
import { ThreadAgent } from './thread-agent.ts'
import { ThreadRuntime, ThreadSessionMode, ThreadSessionOpts } from './thread-sessions.ts'
import { WidgetRef } from './widgets.ts'

/** Thread colour palette keys the app ships (docs/THREADS.md). The schema accepts any short key; see `Thread.color`. */
export const THREAD_COLORS = [
  'red',
  'orange',
  'yellow',
  'lime',
  'mint',
  'cyan',
  'blue',
  'violet',
  'magenta',
  'pink',
] as const
export type ThreadColorKey = (typeof THREAD_COLORS)[number]
export const ThreadColor = z.string().regex(/^[a-z]{1,16}$/)
export const THREAD_TOPIC_MAX = 200
/** Bridge feature: it keeps `Thread.color` and `Thread.topic` and tells the agent about thread edits (docs/THREADS.md). */
export const THREADS_FEATURE = 'threads/2'

/** The most threads the owner may have (the inbox included). */
export const MAX_THREADS = 40
/**
 * Threads kept in all, archived ones included: what the schema reads. Above MAX_THREADS on purpose: a config with more than 40
 * threads must still parse here, so the day the cap lifts no reader is stuck. A web bundle from before #1816 reads at most 40
 * (`.max(40)`) and would fail `ready` and `config.sync` on a longer list, so the bridge does not write one yet.
 */
export const MAX_THREADS_STORED = 500
/**
 * Whether the Mac still counts archived threads toward MAX_THREADS (#1825: two steps). While true, deleting an archived thread is
 * the way to make room. The follow-up flips it to false (archived threads stop counting) once web bundles from before #1816 are
 * gone; the app reads this too, so nothing else changes.
 */
export const BRIDGE_TOTAL_CAP_ENFORCED = true
export const LINKED_THREADS_FEATURE = 'linked-threads/1'

export const Thread = z.object({
  id: ThreadId,
  name: z.string().min(1).max(40),
  icon: z.string().max(16).optional(), // an icon key (THREAD_ICON_KEYS in the web app) or, in older configs, an emoji
  /** A palette key (`orange`, `pink`, ...). Free-form on the wire so a newer app can add colours; unknown keys render default. */
  color: ThreadColor.optional(),
  /** "What goes here": one line the agent reads (`list_threads`) to decide what to post in this thread. */
  topic: z.string().max(THREAD_TOPIC_MAX).optional(),
  kind: z.enum(['fixed', 'agent', 'system']), // fixed = owner config; agent = created by the agent; system = inbox
  order: z.number().int().default(0), // sidebar position; a hand-written config without it keeps file order
  notify: z.enum(['all', 'needs_you', 'off']).default('all'),
  // archived: voice input (docs/archived/voice.md). Old files may still carry `voice_context`: dropped on read, so accepted and ignored.
  archived: z.boolean().default(false),
  created_at: IsoTs,
  /** Sub-threads (sub-threads.ts): the thread this one sits under, one level deep. A value this build can't read is none. */
  parent_id: ThreadId.optional().catch(undefined),
  /** The thread the owner lets this thread pass tasks to. */
  handoff_to: ThreadId.optional().catch(undefined),
  /** Option C (docs/OPTION-C.md): `dedicated` = this thread's own worker session. Absent = `shared`. */
  session: ThreadSessionMode.optional().catch(undefined),
  /** Who answers when it is not Claude (thread-agent.ts): free text, never dropped to none. The Mac's own list says which it offers. */
  agent: ThreadAgent,
  /** The plugins (name@marketplace) switched on for this thread only, on top of the ones switched on for the whole agent. A list this build can't read is none. */
  plugins: ThreadPluginList.optional().catch(undefined),
  /** Which runtime runs the dedicated session: `cli` (a pane, the default) or `sdk` (specs/sdk-ab-thread.md). A value this build can't read is none (cli). */
  runtime: ThreadRuntime.optional().catch(undefined),
  /** A value that is present but not readable as session settings reads as the empty MCP list, never as none: see McpAllowRead. */
  session_opts: ThreadSessionOpts.optional().catch((ctx) =>
    ctx.input === undefined ? undefined : ThreadSessionOpts.parse({ mcp_allow: [] }),
  ),
})

/** The original limit still applies to card answers and peers without message-files/2. */
export const MAX_MESSAGE_ATTACHMENTS = 10
export const MESSAGE_FILES_FEATURE = 'message-files/2'
export const MAX_MESSAGE_ATTACHMENTS_V2 = 30
export const MAX_MESSAGE_FILE_BYTES = MAX_MESSAGE_ATTACHMENTS * 50 * 1024 * 1024

/** Larger batches keep the original total size and picture count. */
export function messageFilesFit(files: readonly { size: number; kind: string; mime: string }[]): boolean {
  return (
    files.reduce((sum, f) => sum + Math.max(0, f.size), 0) <= MAX_MESSAGE_FILE_BYTES &&
    files.filter((f) => f.kind === 'image' || f.mime.toLowerCase().startsWith('image/')).length <=
      MAX_MESSAGE_ATTACHMENTS
  )
}

/** Only for display. The stored message and the signed frame retain all their files. */
export function legacyMessage<T extends Record<string, unknown>>(row: T): T {
  const files = row.attachments
  if (!Array.isArray(files) || files.length <= MAX_MESSAGE_ATTACHMENTS) return row
  return { ...row, attachments: files.slice(0, MAX_MESSAGE_ATTACHMENTS) }
}

export const AttachmentRef = z.object({
  media_id: MediaId,
  kind: z.enum(['image', 'audio', 'voice_note', 'video', 'file', 'html']),
  role: z.enum(['attachment', 'voice_reply']).default('attachment'),
  mime: z.string().max(100),
  name: z.string().max(200),
  size: z
    .number()
    .int()
    .max(50 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), // bridge verifies downloaded bytes against this
  duration_ms: z.number().int().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  waveform: z.string().max(128).optional(), // base64 of 64 peak bytes (0-255)
})

/**
 * AttachmentRef as it appears inside a signed (owner) frame: same fields, `role` required, no defaults.
 * Owner-frame schemas must not rewrite the raw object (3.5 "raw JSON in, raw JSON out").
 */
export const OwnerAttachmentRef = AttachmentRef.extend({ role: z.enum(['attachment', 'voice_reply']) }).strict()

/**
 * One shown MCP app view (a `Message` of kind `app` carries it). Not strict: a newer bridge may add fields. The page
 * is the pinned HTML (`/media/:id/app`); the result is inline up to 128 KiB, else JSON media, never both.
 */
export const AppView = z
  .object({
    view_id: ViewId,
    thread_id: ThreadId,
    label: z.string().min(1).max(60), // the owner's label from the catalog
    server: z.string().min(1).max(120), // display-escaped
    tool: z.string().min(1).max(128),
    resource_uri: z.string().startsWith('ui://').max(2000),
    approval_key: z.string().regex(/^[0-9a-f]{64}$/),
    page: AttachmentRef, // kind 'html'
    csp: AppCsp,
    prefers_border: z.boolean().optional(),
    tool_input: z.record(z.string(), z.unknown()).refine(jcsAtMost(APP_TOOL_INPUT_MAX), 'tool_input too large'),
    tool_result: McpCallToolResult.refine(jcsAtMost(APP_TOOL_RESULT_MAX), 'tool_result too large').optional(),
    tool_result_media: AttachmentRef.optional(),
    calls_until: IsoTs, // shown_at + 24 h
    shown_at: IsoTs,
  })
  .refine((v) => (v.tool_result === undefined) !== (v.tool_result_media === undefined), {
    message: 'exactly one of tool_result and tool_result_media',
  })
  .refine((v) => v.page.kind === 'html', { message: 'page must be an html attachment' })
export type AppViewT = z.infer<typeof AppView>

/**
 * A client-side action a chat message offers (the bridge's quiet-agent notice: "Open its terminal"). It is not a command: it carries no
 * authority and nothing is sent anywhere when it is used, the app only moves to a screen. The list is closed (one kind today), the
 * object keeps only its own keys, and a message whose `actions` the reader cannot understand shows its text with no button.
 */
export const MessageAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open_terminal'), thread: ThreadId }),
  // Sign in to an MCP server that asked for it (mcp-signin.ts). The row carries no page address: the button sends the signed
  // `mcp_sign_in_start`, and the address comes back only in the reply to that. `host` is the server's own configured host (never a login
  // address), shown so the owner sees where they are signing in. Only the bridge mints this row (MESSAGE_ACTION_MINTERS).
  z.object({
    kind: z.literal('mcp_signin'),
    server: z.string().min(1).max(120),
    host: z.string().min(1).max(120).optional(),
    // set on the short note a thread shows ("Sign in from Main"): the thread whose session reported the server. The sign-in itself is
    // always Main's (the signed start has no thread); the thread's server follows once Main is signed in and `/mcp reconnect` is run.
    thread: ThreadId.optional(),
  }),
])
export type MessageActionT = z.infer<typeof MessageAction>
/**
 * Who may put each action on a row. Both are the live bridge's own: a row's `actions` are set only by the bridge's system notices
 * (context.ts postSystemNotice), and no agent tool, headless post or card kind (CARD_KIND_TABLE) carries them. The sign-in row is not a
 * Card, so it is not in that table: adding a kind there would widen the wire enum of every card for a row that is not one.
 */
export const MESSAGE_ACTION_MINTERS = { open_terminal: 'bridge', mcp_signin: 'bridge' } as const satisfies Record<
  MessageActionT['kind'],
  'bridge'
>

export const Message = z
  .object({
    id: MsgId,
    thread_id: ThreadId,
    seq: z.number().int().optional(), // seq assigned by relay
    // 'hook' + kind 'event' = an integration event row (7.1). 'app' = an MCP app view or its echo row (bridge-minted only).
    author: z.enum(['owner', 'agent', 'system', 'hook', 'app']),
    kind: z.enum(['text', 'voice_note', 'file', 'event', 'card', 'call_record', 'voice_turn', 'app']),
    text: z.string().max(32_000).optional(),
    format: z.enum(['markdown', 'plain']).default('plain'),
    reply_to: MsgId.optional(),
    rewind_after_seq: z.number().int().positive().optional().catch(undefined),
    rewind_through_seq: z.number().int().positive().optional().catch(undefined),
    /**
     * On a system row the Mac writes when the owner changed a message the agent had not read (frames-waiting.ts): the message, and its new
     * words, or no `text` when it was withdrawn. The app applies it to its copy of that message. An unreadable value reads as absent.
     */
    waiting_change: z
      .object({ message_id: MsgId, text: z.string().min(1).max(32_000).optional() })
      .optional()
      .catch(undefined),
    attachments: z.array(AttachmentRef).max(MAX_MESSAGE_ATTACHMENTS_V2).refine(messageFilesFit).default([]),
    transcript: z
      .object({ text: z.string(), engine: z.string().max(40), status: z.enum(['pending', 'done', 'failed']) })
      .optional(),
    event_id: EventId.optional(),
    card_id: CardId.optional(),
    // 'share' = a row from share-to-Talos
    via: z.enum(['app', 'voice', 'headless', 'hook', 'share']).default('app'),
    call: z
      .object({ voice_session_id: VoiceId, duration_s: z.number().int(), delegations: z.number().int() })
      .optional(),
    // 'not_delivered' (D38): the relay gave up on a message the Mac never took. 'waiting': it stays on the relay until the
    // device it came from is paired with the Mac (WAITING_FEATURE). An unknown value reads as no receipt.
    receipt: z.enum(['sent', 'waiting', 'delivered', 'seen', 'not_delivered']).optional().catch(undefined),
    created_at: IsoTs,
    edited_at: IsoTs.optional(),
    /** Notes the owner attached from the memory browser. */
    refs: z.array(MessageRef).max(5).optional(),
    /** Shared material (either share path). Always wrapped external by the bridge; never part of `text`. */
    share_content: ShareContent.optional(),
    /** Which share link a token share arrived through ("iPhone"), for "Shared via {label}". Set by the relay only. */
    share_label: z.string().min(1).max(40).optional(),
    /**
     * MCP app view (kind `app`). A view that fails to parse reads as absent: the row degrades to "can't show this app",
     * it does not take the frame down. `appMessageProblem` is the mint-time check that the pair is consistent.
     */
    app: AppView.optional().catch(undefined),
    /** The view an echo row (author `app`, kind `text`) belongs to. */
    app_view_id: ViewId.optional(),
    /**
     * An org page publish_page put in the thread (docs/ORG-PAGES-SPEC.md): the row is an ordinary agent text message, and
     * an app that knows pages shows it as a page card. A value that fails to parse reads as absent, so the row stays its
     * text, and an older app that does not know the field shows the text too.
     */
    page: PageRef.optional().catch(undefined),
    /**
     * A list or note widget_save put in the thread (widgets.ts): an ordinary agent text message that an app which knows them draws as a
     * list to tick. A value that fails to parse reads as absent, so the row stays its text.
     */
    widget: WidgetRef.optional().catch(undefined),
    /**
     * A hand-off between Talos sessions (system rows the live bridge writes). The label ("Talos → Trip lead: TASK") is data
     * here, not part of `text`, so the body cannot imitate it. An unreadable value reads as absent.
     */
    handoff: z
      .object({
        label: z.string().min(1).max(160),
        type: z.enum(['TASK', 'RESULT', 'BLOCK']),
        other_thread_id: ThreadId.optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    /**
     * A heartbeat digest row (system rows the live bridge writes). Its text came from outside (an issue title, a subject), so
     * the app draws it under a fixed "Heartbeat" label as a quote, never as a Talos notice. Anything but `true` reads as absent.
     */
    heartbeat: z.literal(true).optional().catch(undefined),
    /**
     * A row copied from an earlier Claude chat during setup (written by the Mac only). Its `author` is who is shown as speaking;
     * it is never proof that the owner said it, so every check on the owner's words skips it.
     */
    imported: z.literal(true).optional().catch(undefined),
    /** Buttons this row offers (system rows the live bridge writes): see MessageAction. An older reader ignores the field; an unreadable value reads as absent. */
    actions: z.array(MessageAction).max(3).optional().catch(undefined),
    /** Short answers an agent text message offers when it ends in a question (message-choices.ts). Any other row, or an unreadable value, reads as absent. */
    choices: MessageChoices.optional().catch(undefined),
  })
  .refine((m) => m.attachments.length <= MAX_MESSAGE_ATTACHMENTS || (m.author === 'owner' && m.via === 'app'))
  .overwrite((m) =>
    m.choices !== undefined && (m.author !== 'agent' || m.kind !== 'text') ? { ...m, choices: undefined } : m,
  )

/** Icon keys a card kind may name. The app maps each key to a drawing; a key with no drawing fails its type check. */
export type CardIconKey =
  | 'mail'
  | 'chat'
  | 'rocket'
  | 'arrow-up'
  | 'megaphone'
  | 'card-pay'
  | 'scale'
  | 'diamond'
  | 'clock'
  | 'alert'
  | 'settings'
  | 'keyboard'
  | 'undo'
  | 'lock'

/** What the table records for one kind. Every field is required, so a new kind that leaves one out fails to compile. */
type CardKindFacts = {
  /** 'agent' kinds come from the agent's `card` tool (and headless `POST /bridge/post`; an allowlist, so a new kind is
   *  refused until it is listed as 'agent'); 'bridge' kinds only from the live bridge's own data. */
  minter: 'agent' | 'bridge'
  /** The word the card header shows. */
  label: string
  /** The small glyph beside the label in text-only places. */
  glyph: string
  /** The drawing key for the card's icon. */
  icon: CardIconKey
  /** The owner may edit the body (when the card also allows edits). */
  bodyEditable: boolean
  /** A card of this kind may name no destination. Every other kind needs at least one. */
  destinationOptional: boolean
  /** A notification may offer Approve for this kind (the card must also be complete). The rest open in the app only. */
  nativeApprovable: boolean
  /** With trust mode on, a card of this kind is high risk; every other kind is low. */
  highRiskUnderTrust: boolean
  /** The bridge acts on the decision itself; the agent is never told about it. */
  bridgeHandled: boolean
}

/**
 * Every card kind, in wire order, with the facts each rule used to keep in its own list. This is the one list: the
 * `Card.kind` enum, the agent and bridge-only arrays, the app's labels and icons, notification approval, body edits,
 * the destination rule, the trust-mode risk rule and the bridge's handled set all follow it.
 */
export const CARD_KIND_TABLE = {
  email: {
    minter: 'agent',
    label: 'Email',
    glyph: '✉',
    icon: 'mail',
    bodyEditable: true,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  message: {
    minter: 'agent',
    label: 'Message',
    glyph: '💬',
    icon: 'chat',
    bodyEditable: true,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  deploy: {
    minter: 'agent',
    label: 'Deploy',
    glyph: '🚀',
    icon: 'rocket',
    bodyEditable: false,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  // Minted only by the bridge, for a git push the action rules stopped: the agent's own cards (and what it is told about
  // them) are unchanged, and its "deploy" card for a push is still covered by an older deploy grant.
  push: {
    minter: 'bridge',
    label: 'Push',
    glyph: '⬆',
    icon: 'arrow-up',
    bodyEditable: false,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  publish: {
    minter: 'agent',
    label: 'Publish',
    glyph: '📣',
    icon: 'megaphone',
    bodyEditable: true,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  purchase: {
    minter: 'agent',
    label: 'Purchase',
    glyph: '💳',
    icon: 'card-pay',
    bodyEditable: false,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: true,
    bridgeHandled: false,
  },
  decision: {
    minter: 'agent',
    label: 'Decision',
    glyph: '⚖',
    icon: 'scale',
    bodyEditable: false,
    destinationOptional: true,
    nativeApprovable: true,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  generic: {
    minter: 'agent',
    label: 'Card',
    glyph: '◇',
    icon: 'diamond',
    bodyEditable: false,
    destinationOptional: true,
    nativeApprovable: true,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  schedule: {
    minter: 'bridge',
    label: 'Schedule',
    glyph: '⏱',
    icon: 'clock',
    bodyEditable: false,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  permission: {
    minter: 'bridge',
    label: 'Permission',
    glyph: '⚠',
    icon: 'alert',
    bodyEditable: false,
    destinationOptional: true, // the bound tool call is the whole card (docs/CLAUDE-CODE.md C3.2)
    nativeApprovable: true,
    highRiskUnderTrust: false,
    bridgeHandled: true,
  },
  app_action: {
    minter: 'bridge',
    label: 'App request',
    glyph: '◇',
    icon: 'diamond',
    bodyEditable: false,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: false,
  },
  // an agent-proposed settings change the bridge applies on approval (docs/SETTINGS O1); relay feature config-propose/1
  config: {
    minter: 'bridge',
    label: 'Setting',
    glyph: '⚙',
    icon: 'settings',
    bodyEditable: false,
    destinationOptional: false,
    nativeApprovable: false,
    highRiskUnderTrust: false,
    bridgeHandled: true,
  },
  // a known Claude Code dialog in a thread session (trust, MCP consent, login) answered with a tap (dialog-card.ts); relay feature needs-you/1
  dialog: {
    minter: 'bridge',
    label: 'Question',
    glyph: '⌨',
    icon: 'keyboard',
    bodyEditable: false,
    destinationOptional: true,
    nativeApprovable: false, // a notification opens the app: the owner sees the options before pressing anything
    highRiskUnderTrust: false,
    bridgeHandled: true,
  },
  // Retired: Undo was removed. The kind stays so a card still in somebody's history draws; nothing makes one any more.
  undo: {
    minter: 'bridge',
    label: 'Undo',
    glyph: '↶',
    icon: 'undo',
    bodyEditable: false,
    destinationOptional: true,
    nativeApprovable: false, // it rewrites and may delete files: approved in the app only
    highRiskUnderTrust: true,
    bridgeHandled: true,
  },
  // a private card for a password or key (secret-card.ts, #2464): the value goes from the owner's device to the Mac as a sealed
  // `secret.give`, never through this card's own resolve; No thanks is the one thing card.resolve may say. Relay feature secret-card/1
  secret: {
    minter: 'bridge',
    label: 'Private',
    glyph: '🔒',
    icon: 'lock',
    bodyEditable: false,
    destinationOptional: true,
    nativeApprovable: false, // a notification opens the app and says nothing of what is asked
    highRiskUnderTrust: false,
    bridgeHandled: true,
  },
} as const satisfies Record<string, CardKindFacts>

export type CardKind = keyof typeof CARD_KIND_TABLE
export type AgentCardKind = {
  [K in CardKind]: (typeof CARD_KIND_TABLE)[K]['minter'] extends 'agent' ? K : never
}[CardKind]
export type BridgeOnlyCardKind = Exclude<CardKind, AgentCardKind>

/** Every card kind, in wire order. */
export const CARD_KINDS = Object.keys(CARD_KIND_TABLE) as [CardKind, ...CardKind[]]

/** Card kinds the agent's `card` tool (and headless `POST /bridge/post`) may mint. An allowlist: a new kind is refused. */
export const AGENT_CARD_KINDS = CARD_KINDS.filter(
  (k) => CARD_KIND_TABLE[k].minter === 'agent',
) as readonly AgentCardKind[]
/** Card kinds only the live bridge mints, from its own data (a scheduler record, a Claude Code permission request). */
export const BRIDGE_ONLY_CARD_KINDS = CARD_KINDS.filter(
  (k) => CARD_KIND_TABLE[k].minter === 'bridge',
) as readonly BridgeOnlyCardKind[]
export function isAgentCardKind(kind: unknown): kind is AgentCardKind {
  return typeof kind === 'string' && (AGENT_CARD_KINDS as readonly string[]).includes(kind)
}

/** The facts for a kind, or undefined for one this build does not know (a newer peer's kind, or a name like "constructor"). */
export function cardKindFacts(kind: unknown): (typeof CARD_KIND_TABLE)[CardKind] | undefined {
  return typeof kind === 'string' && Object.hasOwn(CARD_KIND_TABLE, kind)
    ? CARD_KIND_TABLE[kind as CardKind]
    : undefined
}

/** Card kinds whose decision the bridge acts on itself; the agent is never told about them. */
export function isBridgeHandledCardKind(kind: unknown): boolean {
  return cardKindFacts(kind)?.bridgeHandled === true
}

export const CardAction = z.enum(['primary', 'kill', 'revise', 'expired']) // 'expired' only ever set by bridge/relay

export const CardField = z.object({
  key: z.string().max(40),
  label: z.string().max(40),
  value: z.string().max(20_000),
  editable: z.boolean().default(false),
  multiline: z.boolean().default(false),
})

export const Card = z.object({
  id: CardId,
  thread_id: ThreadId,
  // The kinds are CARD_KIND_TABLE; the agent's `card` tool takes AGENT_CARD_KINDS only.
  kind: z.enum(CARD_KINDS),
  title: z.string().max(120),
  summary: z.string().max(280).optional(),
  destination: z.array(z.object({ label: z.string().max(20), value: z.string().max(500) })).max(6), // >=1 unless kind=decision|generic
  body: z.string().max(20_000).optional(),
  body_format: z.enum(['markdown', 'plain']).default('plain'),
  fields: z.array(CardField).max(12).default([]),
  attachments: z.array(AttachmentRef).max(10).default([]),
  warning: z.string().max(160).optional(), // e.g. "Goes outside this app. Can't be unsent."
  primary_label: z.string().max(32), // "Send", "Deploy to prod", "Pay $40", "Approve"
  kill_label: z.string().max(32), // the no button: "No, keep it", "Cancel order"
  allow_edit: z.boolean().default(true),
  allow_revise: z.boolean().default(true),
  risk: z.enum(['low', 'high']), // high = leaves the app / irreversible / spends / deletes: a label (wording, never from the lock screen); no passkey
  origin: z.enum(['chat', 'background']),
  payload: z.unknown().optional(), // agent's opaque data; <=64 KiB after JCS
  payload_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/), // = payloadHash(CardBinding)
  state: z.enum(['pending', 'resolved', 'done', 'failed', 'expired', 'superseded']),
  resolution: z
    .object({
      action: CardAction,
      at: IsoTs,
      edited: z.boolean(),
      payload_hash: z.string(),
      note: z.string().max(2000).optional(),
      /**
       * When the Mac took the decision. `at` is the owner's signed tap, which a Mac asleep at the time sees hours later;
       * this is the Mac's own clock at that moment, so "how long has it been running" is measured from here. Absent from
       * an older Mac: readers fall back to `at`.
       */
      taken_at: IsoTs.optional().catch(undefined),
      /** Which device took the decision ("Alex's iPhone", "this Mac"), when the card says so. Absent from an older Mac. */
      by: z.string().max(60).optional().catch(undefined),
    })
    .optional(),
  /**
   * `ran: false` = the Mac knows nothing ran (the request was gone, Apps were off), so "ask the agent to retry" is wrong.
   * `ran: 'unknown'` = the Mac cannot say: it stopped while handing the decision to the agent, or an app's server had the call
   * and gave no usable answer. Check before asking again.
   * Anything else a reader does not know reads as unset.
   */
  result: z
    .object({
      ok: z.boolean(),
      text: z.string().max(500),
      at: IsoTs,
      ran: z
        .union([z.boolean(), z.literal('unknown')])
        .optional()
        .catch(undefined),
    })
    .optional(),
  /**
   * The plain explanation of a permission card (permission-explain.ts). Beside the card, not in its binding: absent from a card
   * made without an explainer and from an older Mac; a value a reader does not know reads as unset.
   */
  explain: PermissionExplain.optional().catch(undefined),
  /**
   * What Talos itself saw in a permission call (permission-seen.ts), there from the first moment. Beside the card, not in its
   * binding; absent from an older Mac or relay, and a value a reader cannot read reads as unset.
   */
  seen: CardSeen.optional().catch(undefined),
  /**
   * A permission card raised for a PermissionRequest hook: Deny can carry the owner's note (kill + `note`), which the hook puts in
   * its deny answer. Beside the card, not in its binding; absent from a channel-relay card (its verdict has no room for words), from
   * an older Mac and from an older relay; a value a reader does not know reads as unset, and the app then offers no note.
   */
  deny_note: z.literal(true).optional().catch(undefined),
  /**
   * A permission card whose request asked not to open on approve (an SDK thread's `defaultToNo`): the app puts Deny first and shows the
   * caution whatever other note the card carries. Beside the card, not in its binding; a value a reader does not know reads as unset.
   * The notification never offers Approve for it, and it has no "for this session" (the bridge withholds `session_allow`).
   */
  default_no: z.literal(true).optional().catch(undefined),
  /**
   * A permission card raised for a PermissionRequest hook, when Claude Code offered a rule that names what it allows: a third
   * choice, "Allow for this session" (the owner's signed tap carries `session: true`). The rules are only for the words on the button;
   * the hook prints its own stored copy of Claude Code's offer. Beside the card, not in its binding; absent from a channel-relay card,
   * an older Mac and an older relay. A value a reader does not know reads as unset, and the app then offers no third button.
   * The checks that matter are in permission.ts `cleanSessionRules`; the app runs them again before it shows anything.
   */
  session_allow: z
    .object({
      rules: z
        .array(z.object({ tool: z.string().min(1).max(640), content: z.string().min(1).max(1600) }))
        .min(1)
        .max(3),
      /**
       * The bridge will also keep these rules as an "Always allow" (always-allow-tools.ts) in this scope: `main`, or the proven thread's id.
       * Only on a card whose scope the bridge could prove and whose list has room. Absent: no Always allow button.
       */
      always_scope: z.string().min(1).max(64).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  /**
   * Why a permission card asked, when the bridge could prove it (permission.ts PERMISSION_ASKED_WHY_TEXT). Beside the card, not in
   * its binding. Absent when the reason is not known; a value a reader does not know reads as unset, and the app draws no line.
   */
  asked_why: z.literal('your_rule').optional().catch(undefined),
  related_event_id: z.string().optional(),
  supersedes: CardId.optional(),
  /**
   * Why the bridge or relay ended the card as `expired` (from `card.update`'s `reason`): a short code or a plain sentence.
   * Beside the card, not in its binding. The app words the codes it knows and shows nothing for one it does not.
   */
  reason: z.string().max(80).optional().catch(undefined),
  created_at: IsoTs,
  expires_at: IsoTs,
  /**
   * When the card dies on the relay's clock: `expires_at` (the Mac's clock) moved by the offset the relay measured at the
   * bridge's hello. Set by the relay on what it sends the apps, never by the Mac, and beside the card, not in its binding or
   * its signature: advisory, so an app shows the buttons for as long as the relay holds the card open. Absent from an older
   * relay; a value a reader cannot read is unset, and the app falls back to `expires_at`.
   */
  relay_expires_at: IsoTs.optional().catch(undefined),
})

/** The card's expiry as the relay keeps it: `relay_expires_at` when the relay sent one, else `expires_at`. In ms. */
export function cardExpiryMs(card: Pick<CardT, 'expires_at' | 'relay_expires_at'>): number {
  const relay = card.relay_expires_at ? Date.parse(card.relay_expires_at) : Number.NaN
  return Number.isFinite(relay) ? relay : Date.parse(card.expires_at)
}

/** What the owner approves: everything the card renders, plus the opaque payload (shown under "Details"). */
export const CardBinding = Card.pick({
  id: true,
  thread_id: true,
  kind: true,
  title: true,
  summary: true,
  destination: true,
  body: true,
  body_format: true,
  warning: true,
  primary_label: true,
  kill_label: true,
  risk: true,
  origin: true,
  allow_edit: true,
  allow_revise: true,
  expires_at: true,
  payload: true,
}).extend({
  fields: z.array(CardField.pick({ key: true, label: true, value: true, editable: true, multiline: true })),
  attachments: z.array(AttachmentRef.pick({ media_id: true, kind: true, sha256: true, name: true, mime: true })),
})
export type CardBinding = z.infer<typeof CardBinding>
export type CardT = z.infer<typeof Card>

/**
 * Builds the binding from a card. Optional keys that are absent stay absent (JCS drops nothing, so `undefined` must
 * never be present: it would make the hash depend on how the card was constructed).
 */
export function bindingFrom(card: CardT): CardBinding {
  const b: Record<string, unknown> = {
    id: card.id,
    thread_id: card.thread_id,
    kind: card.kind,
    title: card.title,
    destination: card.destination,
    body_format: card.body_format,
    primary_label: card.primary_label,
    kill_label: card.kill_label,
    risk: card.risk,
    origin: card.origin,
    allow_edit: card.allow_edit,
    allow_revise: card.allow_revise,
    expires_at: card.expires_at,
    fields: card.fields.map((f) => ({
      key: f.key,
      label: f.label,
      value: f.value,
      editable: f.editable,
      multiline: f.multiline,
    })),
    attachments: card.attachments.map((a) => ({
      media_id: a.media_id,
      kind: a.kind,
      sha256: a.sha256,
      name: a.name,
      mime: a.mime,
    })),
  }
  if (card.summary !== undefined) b.summary = card.summary
  if (card.body !== undefined) b.body = card.body
  if (card.warning !== undefined) b.warning = card.warning
  if (card.payload !== undefined) b.payload = card.payload
  return b as CardBinding
}

/** The body is editable iff allow_edit && kind is email, message or publish. */
export function isBodyEditable(card: Pick<CardT, 'allow_edit' | 'kind'>): boolean {
  return card.allow_edit && cardKindFacts(card.kind)?.bodyEditable === true
}

/** Longest `NormalizedEvent.body`: the 4,000 characters of text an integration keeps, and room for the line that says it was cut. */
export const BODY_MAX_CHARS = 4500

/** The line that tells the agent it read only part of a message. One wording for the integrations and the bridge. */
export const bodyCutLine = (cutAt: number, fullAt: string): string =>
  `(message cut at ${cutAt} characters; the full text is in ${fullAt})`

export const NormalizedEvent = z.object({
  id: EventId,
  source: IntegrationId,
  connection: ConnId,
  kind: z.string().regex(/^[a-z_]+\.[a-z_]+$/), // 'slack.dm', 'github.review_requested', 'gmail.message', ...
  title: z.string().max(200),
  summary: z.string().max(280), // deterministic, no LLM
  // The message or comment text itself, for the agent only (#2060): up to 4,000 characters of text plus the "message cut" line
  // when it was cut. Absent when the summary already holds it all. Old readers drop it; the apps never get it.
  body: z.string().max(BODY_MAX_CHARS).optional(),
  // About `body` (#2063), so the bridge can write the "message cut" line itself, after the text is cleaned: where the full
  // text is, and the length it was cut at when it was. `body` still ends with that line, for a bridge that does not know this
  // field. `full_at` may hold a sender's words (a mail subject): for the agent only, like `body`.
  body_info: z.object({ full_at: z.string().max(160), cut_at: z.number().int().nonnegative().optional() }).optional(),
  url: HttpsUrl.optional(),
  actor: z.object({
    name: z.string().max(120).optional(),
    id: z.string().max(120).optional(),
    email: z.string().max(200).optional(),
  }),
  ts: IsoTs,
  thread: ThreadId,
  work: z.boolean(),
  priority: z.enum(['high', 'normal', 'low']),
  dedup_key: z.string().max(300),
  raw_ref: z.string().optional(), // raw payload stays on the relay (7 days); fetched via inbox_raw
  reply_to: ReplyTo.optional(), // Slack bot events only (#1812); for the bridge, never the apps; old bridges strip it
})

/**
 * The longest one snooze of an inbox item may last. The relay cuts a later time to this, and the app offers none later.
 * A snoozed item is not deleted by the clean-up, so this is what keeps it from staying for ever.
 */
export const MAX_SNOOZE_MS = 30 * 86_400_000

export const InboxItem = NormalizedEvent.omit({
  dedup_key: true,
  raw_ref: true,
  reply_to: true,
  body: true,
  body_info: true,
}).extend({
  state: z.enum(['new', 'read', 'done', 'snoozed']),
  snooze_until: IsoTs.optional(),
  agent_summary: z.string().max(140).optional(), // set by the agent via inbox_triage
  card_id: CardId.optional(),
  expires_soon: z.boolean().optional(), // a new item the relay deletes within 7 days; only in GET /api/inbox
})

export const ThreadStatus = z.object({
  thread_id: ThreadId,
  state: z.enum(['idle', 'working', 'needs_you', 'on_call', 'queued']),
  label: z.string().max(80).optional(),
  since: IsoTs,
})

/**
 * How many feature names a features list may carry (`hello.client.features`, `ready.features`, `presence.features`).
 * Parsers before this widening allowed `FEATURES_MAX_V1`, and refuse the whole frame over it, so a list sent to a peer
 * that may be older stays at or under that: the bridge sends more only to a relay that lists `WIDE_FEATURES_FEATURE`, and
 * the relay sends an app more only when the app's hello lists it.
 */
export const FEATURES_MAX = 64
export const FEATURES_MAX_V1 = 20
/** In `ready.features` and an app's `hello.client.features`: this peer reads features lists of up to `FEATURES_MAX`. */
export const WIDE_FEATURES_FEATURE = 'features-64/1'
/**
 * In a bridge's `hello.client.features`: this bridge reads a `ready.features` of up to `FEATURES_MAX`. A relay sends the first
 * `FEATURES_MAX_V1` of its own list to every bridge (an older one refuses a longer `ready`) and the rest only to a bridge
 * that lists this (features-cap.ts `readyFeaturesFor`), so a relay feature added past 20 reaches new bridges and costs old ones nothing.
 */
export const READY_WIDE_FEATURE = 'ready-64/1'
export const FeatureList = z.array(z.string().max(40)).max(FEATURES_MAX)

export const Presence = z.object({
  bridge_online: z.boolean(),
  last_seen: IsoTs.nullable(),
  queue_depth: z.number().int(),
  /** The connected bridge's `hello.client.features`, echoed by the relay (e.g. 'schedules/1'; docs/SCHEDULES.md S1.5). */
  features: FeatureList.optional(),
  /**
   * Main's first-start state, from the connected bridge's last health beat (main-state.ts): `signin` is the app's "sign in
   * on your PC" banner. Only while the bridge is online. Optional, and a word this build does not know is dropped.
   */
  main: MainState.optional().catch(undefined),
  /**
   * When `features` was last heard from a live bridge. While the bridge is offline the relay keeps the LAST-KNOWN list,
   * so the app shows Search and Memory as "Needs your Mac" instead of hiding them.
   */
  features_at: IsoTs.optional(),
  /**
   * A bridge was replaced by a newer one with the same key and has not come back since. With `bridge_online` true that is
   * "two bridges use this key"; with it false the newer one has gone too and the older one has not rejoined yet. Absent from
   * an older relay.
   */
  superseded: z.boolean().optional(),
  /**
   * The bridge is offline but the Mac's background helper is answering, so the Mac is on and `agent.recover` restart can still
   * reach it (helper-restart.ts). Only ever present as true with `bridge_online` false; absent from an older relay.
   */
  restart_helper: z.boolean().optional(),
  /** When a new Mac's request, or the answer to one, last changed (ms): the app then reads GET /api/new-mac. Apps only, never the Mac. */
  new_mac: z.number().int().optional().catch(undefined),
})

/** ECDSA P-256 public key as a JWK (device keys). */
export const JwkP256 = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})

export const Device = z.object({
  id: DeviceId,
  name: z.string().min(1).max(80),
  pubkey_jwk: JwkP256,
  pinned: z.boolean(),
  revoked: z.boolean(),
  created_at: IsoTs,
  last_used_at: IsoTs.nullable(),
  /** True when another live device signs in with the same passkey, so revoking this device does not remove that passkey. Absent from older relays. */
  shared_passkey: z.boolean().optional(),
  /** When this device first proved its key at sign-in or enrollment; null until then. Absent from older relays. */
  login_proven_at: IsoTs.nullable().optional(),
})

export type ThreadT = z.infer<typeof Thread>
export type MessageT = z.infer<typeof Message>

/**
 * The history row of a card (`kind:'card'`), written by the Mac for search and its own pages and built by the relay for
 * its own pages. One shape, with an id derived from the card's, so a card that arrives from both sources is one row.
 */
export function cardHistoryRow(
  c: Pick<CardT, 'id' | 'thread_id' | 'title' | 'created_at'> & { summary?: string | undefined },
): MessageT {
  return {
    id: `m_${c.id.slice(2)}`,
    thread_id: c.thread_id,
    author: 'agent', // a schedule card's words are the agent's proposal: never a `system` row
    kind: 'card',
    text: [c.title, c.summary].filter(Boolean).join('\n'),
    format: 'plain',
    attachments: [],
    card_id: c.id,
    via: 'app',
    created_at: c.created_at,
  }
}
export type AttachmentRefT = z.infer<typeof AttachmentRef>
export type NormalizedEventT = z.infer<typeof NormalizedEvent>
export type InboxItemT = z.infer<typeof InboxItem>
export type ThreadStatusT = z.infer<typeof ThreadStatus>
export type PresenceT = z.infer<typeof Presence>
export type DeviceT = z.infer<typeof Device>
export type JwkP256T = z.infer<typeof JwkP256>
/** A device key's signature over a relay nonce (device-proof.ts says what is signed). */
export const DeviceProof = z.object({
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
})
export type CardActionT = z.infer<typeof CardAction>

/** True for any row that only the live bridge may mint: an app view, or an echo row of one. */
export function isAppMessage(m: Pick<MessageT, 'author' | 'kind'> & { app_view_id?: unknown; app?: unknown }): boolean {
  return m.author === 'app' || m.kind === 'app' || m.app_view_id !== undefined || m.app !== undefined
}

/**
 * Mint-time consistency of an app row (the schema alone cannot say: a bad `app` reads as absent so one broken view does
 * not drop a frame). A view row is kind `app`, author `app`, with `app`. An echo row is kind `text`, author `app`, with
 * `app_view_id` and no `app`. Anything else that touches app fields is a problem. Returns the first problem, or
 * `undefined` for a row that is not an app row or is a valid one.
 */
export function appMessageProblem(m: MessageT): string | undefined {
  if (!isAppMessage(m)) return undefined
  if (m.author !== 'app') return "app rows must have author 'app'"
  if (m.kind === 'app') {
    if (m.app === undefined) return "kind 'app' needs a valid app view"
    if (m.app_view_id !== undefined) return "kind 'app' takes app, not app_view_id"
    if (m.app.thread_id !== m.thread_id) return 'app view belongs to another thread'
    return undefined
  }
  if (m.kind === 'text') {
    if (m.app_view_id === undefined) return 'an app echo row needs app_view_id'
    if (m.app !== undefined) return 'an app echo row carries no app view'
    return undefined
  }
  return "app rows are kind 'app' or 'text'"
}
