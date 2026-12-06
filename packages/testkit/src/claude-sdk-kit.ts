// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts @ a22a4f9bba
//
// The Claude Agent SDK test kit for the bridge's sdk-thread runner, in plain TypeScript (T3's is written in Effect and replays recorded
// transcripts). Three parts, on the one fake query in fake-sdk-query.ts:
//  - stream builders: the messages a real `query()` yields (init, text, streamed text deltas, tool calls and their results, results,
//    assistant errors), shaped like the SDK's own, so a test says what happened instead of hand-typing JSON;
//  - `scriptedSdkQuery(script)`: a fake query that plays one scripted turn per user message. It honours the start's
//    `abortController` (the iterator throws AbortError, as the SDK's does), `canUseTool` (an `ask` step calls it and records the
//    answer) and `includePartialMessages` (streamed events reach the runner only when the start asked for them);
//  - canUseTool drivers: call a start's `canUseTool` the way the SDK does (signal, tool use id, request id) and assert what it
//    answered: allow, deny, allow with a changed input, deny that interrupts, a request the abort cut short.
// Types are structural (no import of the SDK): testkit never depends on it.

import {
  type FakeSdk,
  type FakeSdkMessage,
  type FakeSdkOptions,
  fakeSdkQuery,
  type ScriptStep,
} from './fake-sdk-query.ts'

// ---- stream builders ----

const ZERO_USAGE = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

/** The init message. Without an id the scripted child fills in its own session id. */
export function sdkInit(sessionId?: string): FakeSdkMessage {
  return { type: 'system', subtype: 'init', ...(sessionId ? { session_id: sessionId } : {}) }
}

/** An assistant message with the given content blocks (the shape the SDK yields: a full API message). */
export function sdkAssistant(
  content: unknown[],
  over: { parentToolUseId?: string | null; error?: string } = {},
): FakeSdkMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      type: 'message',
      model: 'claude-sonnet-4-6',
      content,
      stop_reason: null,
      stop_sequence: null,
      usage: ZERO_USAGE,
    },
    parent_tool_use_id: over.parentToolUseId ?? null,
    ...(over.error ? { error: over.error } : {}),
  }
}

export function sdkAssistantText(text: string): FakeSdkMessage {
  return sdkAssistant([{ type: 'text', text }])
}

/** An assistant message that carries an API error (rate limit, auth, server error), as the SDK reports one. */
export function sdkAssistantError(
  error: 'authentication_failed' | 'invalid_request' | 'rate_limit' | 'server_error',
  text = 'Claude could not complete this request.',
): FakeSdkMessage {
  return sdkAssistant([{ type: 'text', text }], { error })
}

/** The assistant message that calls a tool. `id` is the tool use id its result (and a canUseTool request) will carry. */
export function sdkToolUse(name: string, input: Record<string, unknown> = {}, id = 'toolu_1'): FakeSdkMessage {
  return sdkAssistant([{ type: 'tool_use', id, name, input }])
}

/** The user message that answers a tool call: its result, or its error (a refused tool reads as an error result). */
export function sdkToolResult(toolUseId: string, content: string, o: { isError?: boolean } = {}): FakeSdkMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(o.isError ? { is_error: true } : {}) }],
    },
  }
}

/** A streamed text delta (only delivered when the start set `includePartialMessages`). */
export function sdkTextDelta(text: string, index = 0): FakeSdkMessage {
  return { type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } } }
}

/** A streamed block start: the first sign of a tool call that is still being written (rerun.ts reads this one). */
export function sdkToolUseStart(name: string, id = 'toolu_1', index = 0): FakeSdkMessage {
  return {
    type: 'stream_event',
    event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
  }
}

/** One entry of a result's `permission_denials` (the SDK keeps the input; the runner must never audit it). */
export function sdkDenial(toolName: string, toolUseId = 'toolu_1', input: Record<string, unknown> = {}) {
  return { tool_name: toolName, tool_use_id: toolUseId, tool_input: input }
}

/** The system message the SDK sends where a compaction cut the conversation. */
export function sdkCompactBoundary(
  o: { trigger?: 'manual' | 'auto'; preTokens?: number; postTokens?: number } = {},
): FakeSdkMessage {
  return {
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: {
      trigger: o.trigger ?? 'manual',
      pre_tokens: o.preTokens ?? 120_000,
      ...(o.postTokens !== undefined ? { post_tokens: o.postTokens } : {}),
    },
  }
}

/** A turn's result message. */
export function sdkResult(
  o: {
    result?: string
    subtype?: string
    isError?: boolean
    numTurns?: number
    denials?: unknown[]
    errors?: string[]
  } = {},
): FakeSdkMessage {
  return {
    type: 'result',
    subtype: o.subtype ?? 'success',
    is_error: o.isError ?? false,
    num_turns: o.numTurns ?? 1,
    result: o.result ?? '',
    duration_ms: 10,
    duration_api_ms: 10,
    total_cost_usd: 0,
    usage: ZERO_USAGE,
    permission_denials: o.denials ?? [],
    ...(o.errors ? { errors: o.errors } : {}),
  }
}

// ---- the scripted fake query ----

/** A fake `query()` that plays `script[N]` when the Nth user message arrives. Same child and checks as `fakeSdkQuery`. */
export function scriptedSdkQuery(script: ScriptStep[][], o: FakeSdkOptions = {}): FakeSdk {
  return fakeSdkQuery({ ...o, script })
}

// ---- canUseTool drivers ----

export type CanUseToolFn = (
  tool: string,
  input: Record<string, unknown>,
  o: Record<string, unknown>,
) => Promise<unknown>

export type PermissionAnswer =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: 'deny'; message: string; interrupt?: boolean }

export type AskOptions = {
  toolUseID?: string
  agentID?: string
  blockedPath?: string
  suggestions?: unknown[]
  /** The abort signal handed over (default: a fresh one that never fires). */
  signal?: AbortSignal
}

function askArgs(o: AskOptions): Record<string, unknown> {
  const toolUseID = o.toolUseID ?? 'toolu_1'
  return {
    signal: o.signal ?? new AbortController().signal,
    toolUseID,
    requestId: toolUseID,
    ...(o.agentID ? { agentID: o.agentID } : {}),
    ...(o.blockedPath ? { blockedPath: o.blockedPath } : {}),
    ...(o.suggestions ? { suggestions: o.suggestions } : {}),
  }
}

/** Calls `canUseTool` as the SDK does and returns what it answered. */
export function askCanUseTool(
  canUseTool: CanUseToolFn,
  tool: string,
  input: Record<string, unknown> = {},
  o: AskOptions = {},
): Promise<PermissionAnswer> {
  return canUseTool(tool, input, askArgs(o)) as Promise<PermissionAnswer>
}

/** A request left open on purpose: `abort()` fires its signal (the SDK does this when the turn is interrupted), `answer` is what comes back. */
export function startCanUseTool(
  canUseTool: CanUseToolFn,
  tool: string,
  input: Record<string, unknown> = {},
  o: AskOptions = {},
) {
  const ac = new AbortController()
  const answer = canUseTool(tool, input, askArgs({ ...o, signal: ac.signal })) as Promise<PermissionAnswer>
  return { answer, signal: ac.signal, abort: () => ac.abort() }
}

function fail(what: string, got: unknown): never {
  throw new Error(`${what}; got ${JSON.stringify(got)}`)
}

/** Asserts an allow; with `updatedInput`, that the input was changed to exactly that. */
export function expectAllow(a: unknown, updatedInput?: Record<string, unknown>): void {
  const r = a as PermissionAnswer | null
  if (!r || r.behavior !== 'allow') fail('expected allow', a)
  if (updatedInput !== undefined && JSON.stringify(r.updatedInput) !== JSON.stringify(updatedInput))
    fail(`expected updatedInput ${JSON.stringify(updatedInput)}`, r.updatedInput)
}

/** Asserts a deny; with `message`, that the message contains it; with `interrupt`, that it did (or did not) end the turn. */
export function expectDeny(a: unknown, o: { message?: string; interrupt?: boolean } = {}): void {
  const r = a as PermissionAnswer | null
  if (!r || r.behavior !== 'deny') fail('expected deny', a)
  if (o.message !== undefined && !r.message.includes(o.message))
    fail(`expected a message containing ${JSON.stringify(o.message)}`, r.message)
  if (o.interrupt !== undefined && (r.interrupt ?? false) !== o.interrupt)
    fail(`expected interrupt ${o.interrupt}`, r.interrupt)
}
