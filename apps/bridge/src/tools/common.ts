import type { BridgeContext } from '../context.ts'
import { touchThread } from '../context.ts'
import type { Audience, ToolRecord } from './define.ts'

export type TextContent = { type: 'text'; text: string }
/** An image for the model (MCP `image` content): base64 data and its type. Only the screen tools send one. */
export type ImageContent = { type: 'image'; data: string; mimeType: string; text?: never }
export type ToolResult = { content: Array<TextContent | ImageContent>; isError?: boolean }
export type JsonSchema = {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}
export type Tool = {
  name: string
  description: string
  inputSchema: JsonSchema
  /** Needs the relay socket (a live session). Headless processes answer these with an error. */
  liveOnly?: boolean
  /** Sent as the tool's `_meta` in tools/list. Only ALWAYS_LOAD is used: Claude Code then loads the tool up front, with no ToolSearch first. */
  _meta?: Record<string, unknown>
  handler: (ctx: BridgeContext, args: Record<string, unknown>) => Promise<ToolResult>
}

export const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
export const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

export class ToolError extends Error {}

/** Claude Code loads a tool carrying this up front, with no ToolSearch first (checked on claude 2.1.332). */
export const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true } as const

type Told = Tool & Partial<Pick<ToolRecord, 'instructions' | 'workerInstructions' | 'sdkMainInstructions' | 'told'>>

/** What this session is told about a tool beyond its description, or null. A tool told to nobody by name (the apps one) is told to whoever gets it. */
const ownWords = (t: Told, who: Audience): string | null => {
  if (who === 'worker' && t.workerInstructions) return t.workerInstructions
  if (who === 'main' && t.sdkMainInstructions) return t.sdkMainInstructions
  return !t.told?.length || t.told.includes(who) ? (t.instructions ?? null) : null
}

/**
 * The tools/list answer: name, description and schema of each tool, plus `_meta` where a tool has one (no `_meta` key where it has none).
 * The tool's own words follow its description: Claude Code reads 16,384 characters of a tool it finds by search, but only 4,096 of the
 * start text (instructions.ts) and of a tool that is always loaded.
 */
export const listedTools = (tools: readonly Told[], who: Audience) =>
  tools.map((t) => ({
    name: t.name,
    description: [t.description, ownWords(t, who)].filter(Boolean).join('\n\n'),
    inputSchema: t.inputSchema,
    ...(t._meta ? { _meta: t._meta } : {}),
  }))

export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export function needStr(args: Record<string, unknown>, key: string, max?: number): string {
  const v = args[key]
  if (typeof v !== 'string' || v === '') throw new ToolError(`${key} is required`)
  if (max !== undefined && v.length > max) throw new ToolError(`${key} is over ${max} characters`)
  return v
}

/** `reply`, `attach` and `card` accept `chat_id` as an alias for `thread_id` (agents used to other chat tools pass it). */
export function threadArg(ctx: BridgeContext, args: Record<string, unknown>): string {
  const id = str(args.thread_id) ?? str(args.chat_id)
  if (!id) throw new ToolError('thread_id is required')
  if (!ctx.config.thread(id)) {
    throw new ToolError(`Unknown thread "${id}". Valid thread ids: ${ctx.config.threadIds().join(', ')}`)
  }
  touchThread(ctx, id)
  return id
}

/**
 * The thread for a tool that POSTS (`reply`, `attach`, `app_show`). An archived thread is refused: the app leaves it out of
 * the thread list and out of every badge, so a row stored there would say "sent" and never be seen. The error names the
 * default thread, where the agent can post it instead. Reading an archived thread stays allowed (`threadArg`). So is a thread
 * another agent answers in, for everyone but its own session: a line of Claude's there would read as that agent's.
 */
export function postThreadArg(ctx: BridgeContext, args: Record<string, unknown>): string {
  const asked = str(args.thread_id) ?? str(args.chat_id)
  const t = asked ? ctx.config.thread(asked) : undefined
  const why = t?.archived
    ? 'is archived, so the owner would not see this there'
    : t && ctx.worker?.thread !== t.id && ctx.config.anotherAgents(t.id)
      ? 'is answered by another agent, and only that one posts there'
      : null
  if (t && why) {
    const fallback = ctx.config.config.default_thread
    const other = fallback !== t.id && !ctx.config.thread(fallback)?.archived
    throw new ToolError(
      `Thread "${t.id}" ${why}. Nothing was posted. ` +
        (other
          ? `Post it to "${fallback}" instead and say it is about "${t.name}".`
          : t.archived
            ? 'Ask the owner to unarchive it.'
            : 'Tell the owner in another thread.'),
    )
  }
  return threadArg(ctx, args)
}

export const threadProps = {
  thread_id: {
    type: 'string',
    description: 'Thread id from list_threads, passed back unchanged from the notification.',
  },
  chat_id: { type: 'string', description: 'Alias for thread_id.' },
}
