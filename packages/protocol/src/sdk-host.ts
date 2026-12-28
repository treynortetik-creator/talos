// Ported from t3code packages/contracts/src/orchestrationV2.ts (turn items) and providerPolicy.ts (approval decision), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// The shared contracts of the SDK runtime: what an SDK thread's runner asks of its host, what it asks the owner, what it reports and
// what it keeps. Types and zod only, no behaviour. The pieces other packages build on (W1 cards, W2 usage, W3a Mac host, W4 trace):
// change a shape here, never fork it there.
import { z } from 'zod'
import { IsoTs, ThreadId } from './ids.ts'
import type { WorkerPlan, WorkerPlanRequest, WorkerPostOutcome } from './worker-port.ts'

// ---- Asking the owner (W1) ----

/** The owner's answer to a permission ask. T3's ProviderApprovalDecision, without `acceptAlways` (Talos keeps that as its own always-allow list). */
export const SdkApprovalDecision = z.enum(['accept', 'acceptForSession', 'decline', 'cancel'])
export type SdkApprovalDecisionT = z.infer<typeof SdkApprovalDecision>

/** What stopped the tool: a permission (`approval`), the agent's own question (`user_input`), an MCP server's form (`elicitation`), a screen dialog (`dialog`). */
export const SdkPermissionKind = z.enum(['approval', 'user_input', 'elicitation', 'dialog'])
export type SdkPermissionKindT = z.infer<typeof SdkPermissionKind>

/** The most questions one ask carries, and the most options of one question. */
export const SDK_ASK_QUESTIONS_MAX = 8
export const SDK_ASK_OPTIONS_MAX = 32
const shortText = z.string().min(1).max(2000)
/**
 * The key of an ask: the SDK's `requestId`, the one id every callback gets (a tool permission, an elicitation and a user dialog alike).
 * `toolUseId` is only extra: an elicitation has none, and a dialog has one only when it belongs to a tool call.
 */
const requestId = z.string().min(1).max(200)
const toolUseId = z.string().min(1).max(200)

/** One question of a user-input ask (T3's OrchestrationV2UserInputQuestion). */
export const SdkQuestion = z.object({
  id: shortText,
  header: shortText,
  question: shortText,
  options: z
    .array(
      z.object({
        label: shortText,
        description: z.string().max(2000),
        value: z.string().max(2000).optional(),
        preview: z.string().max(8000).optional(),
      }),
    )
    .max(SDK_ASK_OPTIONS_MAX),
  multiSelect: z.boolean().optional(),
  allowCustomAnswer: z.boolean().optional(),
  initialAnswer: z.string().max(2000).optional(),
  required: z.boolean().optional(),
})
export type SdkQuestionT = z.infer<typeof SdkQuestion>

/** An MCP server's elicitation (the SDK's ElicitationRequest): `form` asks for structured input, `url` sends the owner to a browser step. */
export const SdkElicitation = z.object({
  serverName: shortText,
  message: z.string().max(8000),
  mode: z.enum(['form', 'url']),
  url: z.string().max(4096).optional(),
  elicitationId: z.string().max(200).optional(),
  /** JSON Schema of the requested form, passed through. */
  requestedSchema: z.record(z.string(), z.unknown()).optional(),
})
export type SdkElicitationT = z.infer<typeof SdkElicitation>

/**
 * The runner asks the owner. It is keyed by `requestId`; the answer echoes it. The safety and display fields are the SDK's own
 * (canUseTool's options), passed through when present: a card must honour `suppressAlwaysAllowRule` and `defaultToNo`, and show
 * `mcpServer` and `matchedAskRule` as what they are (untrusted names, a rule the owner wrote).
 */
export const SdkPermissionAsk = z
  .object({
    requestId,
    thread: ThreadId,
    toolUseId: toolUseId.optional(),
    /** The tool's name; absent for an elicitation or a dialog that belongs to no tool. */
    tool: z.string().min(1).max(200).optional(),
    input: z.unknown(),
    kind: SdkPermissionKind,
    /** The sub-agent that asked, when one did. */
    agentId: z.string().max(200).optional(),
    // canUseTool's safety and display fields
    suppressAlwaysAllowRule: z.boolean().optional(),
    defaultToNo: z.boolean().optional(),
    matchedAskRule: z
      .object({
        source: z.string().max(200),
        toolName: z.string().max(200),
        ruleContent: z.string().max(2000).optional(),
      })
      .optional(),
    mcpServer: z.object({ name: z.string().max(200), source: z.string().max(200) }).optional(),
    title: z.string().max(2000).optional(),
    displayName: z.string().max(200).optional(),
    description: z.string().max(4000).optional(),
    decisionReason: z.string().max(4000).optional(),
    blockedPath: z.string().max(4096).optional(),
    questions: z.array(SdkQuestion).max(SDK_ASK_QUESTIONS_MAX).optional(),
    /** The SDK's permission-update suggestions (the "always allow this" shapes), passed through as the SDK gave them. */
    suggestions: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
    /** With `kind: 'elicitation'`. */
    elicitation: SdkElicitation.optional(),
    /** With `kind: 'dialog'`: which dialog (an open string: an unknown kind is answered cancelled), and its data as the SDK gave it. */
    dialogKind: z.string().min(1).max(64).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((a, ctx) => {
    const need = (ok: boolean, path: string, message: string) => {
      if (!ok) ctx.addIssue({ code: 'custom', path: [path], message })
    }
    if (a.kind === 'approval' || a.kind === 'user_input')
      need(a.tool !== undefined, 'tool', 'an ask for a tool names it')
    if (a.kind === 'elicitation')
      need(a.elicitation !== undefined, 'elicitation', 'an elicitation ask carries its payload')
    if (a.kind === 'dialog') {
      need(a.dialogKind !== undefined, 'dialogKind', 'a dialog ask names its kind')
      need(a.payload !== undefined, 'payload', 'a dialog ask carries its payload')
    }
  })
export type SdkPermissionAskT = z.infer<typeof SdkPermissionAsk>

export const SdkPermissionAnswer = z.object({
  /** The `requestId` of the ask this answers. */
  requestId,
  decision: SdkApprovalDecision,
  /** For a user-input or elicitation ask: question id to the answer (a text, a list of texts, or a form's values). */
  answers: z.record(z.string().max(200), z.unknown()).optional(),
  /** Words the owner gives the agent with a decline. */
  feedback: z.string().max(4000).optional(),
})
export type SdkPermissionAnswerT = z.infer<typeof SdkPermissionAnswer>

// ---- Usage (W2) ----

const count = z.number().int().min(0)

/**
 * One limit window. `id`: `session` and `weekly` for the two plan windows, `weekly_<model>` for a model's own weekly window,
 * `spend_limit` for the company spend meter (a short lowercase name, at most 48 characters). Each window has its own `resetsAt`.
 */
export const SdkLimitWindow = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  label: z.string().min(1).max(80).optional(),
  /** Percent used, 0 to 100. */
  usedPct: z.number().min(0).max(100),
  resetsAt: IsoTs.optional(),
  /** When the reading was taken (a window read from a session that has been idle is older than the rest). */
  asOf: IsoTs.optional(),
})
export type SdkLimitWindowT = z.infer<typeof SdkLimitWindow>

/** The company spend meter: dollars used and allowed in the period. */
export const SdkSpend = z.object({
  usedUsd: z.number().min(0).max(1e9),
  limitUsd: z.number().min(0).max(1e9),
  period: z.enum(['daily', 'weekly', 'monthly']),
})
export type SdkSpendT = z.infer<typeof SdkSpend>

/** The most windows one event carries (packages/protocol/src/usage-readings.ts keeps six). */
export const SDK_LIMIT_WINDOWS_MAX = 6

/**
 * A usage report. Any part may stand alone: a turn's tokens (with `turn`), a limits update (one window is a valid event), a spend
 * reading. An event with none of them is refused. Cost is the client-side list-price estimate.
 */
export const SdkUsageEvent = z
  .object({
    thread: ThreadId,
    turn: count.optional(),
    tokens: z.object({ input: count, output: count, cacheRead: count, cacheNew: count }).optional(),
    costUsd: z.number().min(0).optional(),
    limits: z.array(SdkLimitWindow).min(1).max(SDK_LIMIT_WINDOWS_MAX).optional(),
    spend: SdkSpend.optional(),
  })
  .superRefine((e, ctx) => {
    if (e.tokens === undefined && e.limits === undefined && e.spend === undefined)
      ctx.addIssue({ code: 'custom', message: 'a usage event carries tokens, limits or spend' })
    if (e.tokens !== undefined && e.turn === undefined)
      ctx.addIssue({ code: 'custom', path: ['turn'], message: 'tokens belong to a turn' })
  })
export type SdkUsageEventT = z.infer<typeof SdkUsageEvent>

// ---- Trace items (W4) ----

/** T3's OrchestrationV2TurnItemStatus, all eight values. */
export const SdkItemStatus = z.enum([
  'idle',
  'pending',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
])
export type SdkItemStatusT = z.infer<typeof SdkItemStatus>

const body = z.string().max(65_536)
const itemBase = {
  /** Counts up for the life of the thread (never restarts); the view pages by it. */
  seq: z.number().int().min(1),
  /** ISO time the item was kept. */
  at: z.string().max(40),
  status: SdkItemStatus,
}

const tokens = z.object({ input: count, output: count, cacheRead: count, cacheNew: count })

/**
 * The turn-item union of T3, trimmed to what an SDK thread shows: messages, a tool call, the two asks and a dynamic tool. Three more
 * items carry what Talos's trace keeps beyond those (`turn_result`, `session_init`, `error`), so that every line of today's trace
 * (apps/bridge/src/sdk-thread/trace.ts) fits one item. A tool call is one item per step: the call (`running`) and its result
 * (`completed` or `failed`) share a `toolUseId`; its `approval` is the state of its ask. An ask item is keyed by the ask's
 * `requestId` (`toolUseId` only when it has one).
 */
export const SdkTraceItem = z.discriminatedUnion('type', [
  z.object({ ...itemBase, type: z.literal('user_message'), text: body, truncated: z.boolean().optional() }),
  z.object({
    ...itemBase,
    type: z.literal('assistant_message'),
    text: body,
    truncated: z.boolean().optional(),
    streaming: z.boolean().optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('tool'),
    toolUseId,
    /** The tool call this one ran under (a sub-agent's call), when it did. */
    parentToolUseId: toolUseId.optional(),
    /** Null on a result line (the trace's result names the call by id only). */
    toolName: z.string().min(1).max(200).nullable(),
    input: z.unknown(),
    inputTruncated: z.boolean().optional(),
    /** A file edit as a unified diff. */
    diff: body.optional(),
    output: body.optional(),
    outputTruncated: z.boolean().optional(),
    isError: z.boolean().optional(),
    /** The state of this call's ask: waiting, or the owner's answer. Absent when the call needed none. */
    approval: z.union([z.literal('pending'), SdkApprovalDecision]).optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('approval_request'),
    requestId,
    toolUseId: toolUseId.optional(),
    /** An approval, an elicitation or a dialog all keep their ask here. */
    kind: SdkPermissionKind.optional(),
    tool: z.string().min(1).max(200).optional(),
    prompt: z.string().max(8000).optional(),
    reason: z.string().max(8000).optional(),
    options: z
      .array(z.object({ decision: SdkApprovalDecision, label: shortText, warning: shortText.optional() }))
      .max(8)
      .optional(),
    /** The owner's answer, once given. */
    decision: SdkApprovalDecision.optional(),
    /** The owner was not asked: Talos let the call through by itself, and `reason` says why. */
    by: z.literal('talos').optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('user_input_request'),
    requestId,
    toolUseId: toolUseId.optional(),
    questions: z.array(SdkQuestion).max(SDK_ASK_QUESTIONS_MAX),
    answers: z.record(z.string().max(200), z.unknown()).optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('dynamic_tool'),
    toolName: z.string().min(1).max(200).nullable(),
    input: z.unknown(),
    output: z.unknown().optional(),
    outputOmitted: z.boolean().optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('turn_result'),
    subtype: z.string().max(64),
    isError: z.boolean(),
    /** Tool names the turn was refused (names only). */
    permissionDenials: z.array(z.string().max(200)).max(200),
    durationMs: z.number().min(0).optional(),
    numTurns: z.number().int().min(0).optional(),
    costUsd: z.number().min(0).optional(),
    usage: tokens,
  }),
  z.object({
    ...itemBase,
    type: z.literal('session_init'),
    permissionMode: z.string().max(64),
    mcpServers: z.array(z.object({ name: z.string().max(200), status: z.string().max(64) })).max(200),
    hasReadInbound: z.boolean(),
    hasReply: z.boolean(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('compact_boundary'),
    /** What cut the conversation: the owner's `/compact` or the SDK's own. */
    trigger: z.enum(['manual', 'auto']),
    /** Context size before and after the cut, in tokens, when the SDK said. */
    preTokens: count.optional(),
    postTokens: count.optional(),
  }),
  z.object({
    ...itemBase,
    type: z.literal('api_retry'),
    /** Which attempt this is, how many the CLI allows, and how long it waits before the next (ms). */
    attempt: count,
    maxRetries: count,
    delayMs: count,
    /** The HTTP status that failed the attempt; null for a connection error that had no response. */
    errorStatus: z.number().int().min(100).max(599).nullable(),
    /** The SDK's error word (`overloaded`, `rate_limit`, ...). */
    error: z.string().max(64),
    /** The API sent no response headers within the first-byte window. */
    noResponse: z.boolean().optional(),
  }),
  z.object({ ...itemBase, type: z.literal('error'), text: z.string().max(4096) }),
])
export type SdkTraceItemT = z.infer<typeof SdkTraceItem>

// ---- The SDK driver ----

/** What the SDK driver can do, as flags the app and the router read. `liveTerminal: 'switch'` is a flip to the pane engine; `steer: 'steer'` sends a message that arrives mid-turn into the running turn (it is the next turn's pointer if the turn ends before it is taken). */
export const SdkDriverCapabilities = z.object({
  ownerApprovals: z.boolean(),
  usage: z.boolean(),
  trace: z.boolean(),
  liveTerminal: z.literal('switch'),
  resume: z.boolean(),
  interrupt: z.boolean(),
  steer: z.literal('steer'),
})
export type SdkDriverCapabilitiesT = z.infer<typeof SdkDriverCapabilities>

// ---- The host ----

/** Where the host keeps what the runner reads and writes. Absolute paths. */
export const SdkHomePaths = z.object({
  home: z.string().min(1).max(4096),
  /** `<home>/threads`: each thread's trace file. */
  threadsDir: z.string().min(1).max(4096),
  /** The file the runner keeps its entries in (`<home>/sdk-workers.json`). */
  workersFile: z.string().min(1).max(4096),
})
export type SdkHomePathsT = z.infer<typeof SdkHomePaths>

/**
 * What a host (the Mac bridge, a test) gives the runner, as plain values and functions. The runner's own port
 * (apps/bridge/src/sdk-thread/port.ts, `SdkThreadPort`) extends this interface: the same members under the same names, never a second copy.
 */
export interface SdkHostPort {
  /** The installed `claude` file the SDK runs; null: the host does not know it. Today the runner always uses the launch plan's program; W3a (#179) wires this value in. */
  claudePath(): string | null
  /** The login environment the launch plan builds on; null until it is read. */
  loginEnv(): Record<string, string> | null
  /** The Seatbelt profile of a sandboxed run (Mac); none: no sandbox. */
  sandboxProfilePath?: string
  homePaths: SdkHomePathsT
  /** Is the host's seal (its sandbox and allow-list set-up) intact now? False: the runner starts nothing (fail closed). */
  sealOk(): boolean
  /** The CLI launch plan the SDK options are built from (the host supplies it, so a session starts from the plan a pane would get). */
  plan(o: WorkerPlanRequest): WorkerPlan
  /** One system row into a thread, for what the owner should know. */
  post(thread: string, text: string, quiet?: boolean): Promise<WorkerPostOutcome>
  audit(event: string, fields?: Record<string, string>): void
}
