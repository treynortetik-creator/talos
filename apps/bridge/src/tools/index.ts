import {
  canBeDedicated,
  leadPostThreads,
  leadReadThreads,
  type ProjectSettings,
  threadSessionMode,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { fail, type Tool, type ToolResult } from './common.ts'
import { AGENT_TOOL_GROUPS, type AgentToolGroup, READ_THREAD_TOOLS, SUB_THREAD_POST_TOOLS } from './define.ts'
import { memoryLookupTool } from './memory-lookup.ts'
import { memoryNoteReadTool } from './memory-note-read.ts'
import { sdkPermissionWords } from './permission-mode.ts'
import { projectInboundWords, readInboundTool, workerStoreOf } from './read-inbound.ts'
import { replyWithLast } from './send.ts'
import { AGENT_TOOLS, HEADLESS_BRIDGE_TOOLS, TOOL_RECORDS, tableProblems, WORKER_THREAD_LOCKED_TOOLS } from './table.ts'

/** What does not fit in the table of agent tools (table.ts), for anything the types cannot see. Empty when all is well. server.ts calls it once its logger exists and refuses to start on any line, so the owner finds it in bridge.log (an error thrown at import came before the logger and never reached it). */
export const toolTableProblems = tableProblems

const toolsOf = (keep: (name: string) => boolean): Tool[] => TOOL_RECORDS.filter((t) => keep(t.name))
const inGroups =
  (...groups: AgentToolGroup[]) =>
  (n: string) =>
    groups.includes(AGENT_TOOLS[n]?.group as AgentToolGroup)

/** The Schedules tools are registered unless TALOS_APP_SCHEDULER=off; config_propose and retry_attachment stay either way. */
const NEEDS_SCHEDULER: AgentToolGroup[] = ['schedule']
/** Kept out of the main session's list: apps only when the owner turned them on (APPS below), worker only for a thread's own session. */
const NOT_MAIN: AgentToolGroup[] = ['apps', 'worker']
/** Every group but those, so a group added to AGENT_TOOL_GROUPS is registered without touching this file. */
export const mainGroups = (groups: readonly string[]): AgentToolGroup[] =>
  groups.filter((g) => !NOT_MAIN.includes(g as AgentToolGroup)) as AgentToolGroup[]
const MAIN_GROUPS = mainGroups(AGENT_TOOL_GROUPS)

export const ALL_TOOLS: Tool[] = toolsOf(inGroups(...MAIN_GROUPS))

/** Option C worker mode (docs/OPTION-C.md): its own thread's tools only, plus `read_inbound`. */
export const WORKER_TOOLS: Tool[] = toolsOf((n) => AGENT_TOOLS[n]?.worker === true)

const WORKER_WITHOUT_SCHEDULER: Tool[] = toolsOf(
  (n) => AGENT_TOOLS[n]?.worker === true && !NEEDS_SCHEDULER.includes(AGENT_TOOLS[n].group),
)
const WITHOUT_SCHEDULER = toolsOf(inGroups(...MAIN_GROUPS.filter((g) => !NEEDS_SCHEDULER.includes(g))))
const APPS = toolsOf(inGroups('apps'))

export function toolsFor(env: {
  mainSdk?: boolean
  scheduler: string
  workerThread?: string | undefined
  apps?: boolean | undefined
  fewerRequests?: { last: boolean; threads?: boolean } | undefined
}): Tool[] {
  if (env.workerThread) {
    const own = env.scheduler === 'off' ? WORKER_WITHOUT_SCHEDULER : WORKER_TOOLS
    return env.fewerRequests?.threads ? own.map((t) => (t.name === 'reply' ? replyWithLast : t)) : own
  }
  const base = env.scheduler === 'off' ? WITHOUT_SCHEDULER : ALL_TOOLS
  if (env.mainSdk)
    return [
      ...base.map((t) =>
        t.name === 'permission_mode'
          ? { ...t, description: sdkPermissionWords, told: [], instructions: null }
          : t.name === 'reply' && env.fewerRequests?.last
            ? replyWithLast
            : t,
      ),
      readInboundTool,
      // not pre-allowed (worker-allow.ts): Main reads a pointed note under its own permission mode, as a thread session does
      memoryNoteReadTool,
      ...(env.apps ? APPS : []),
    ]
  return env.apps ? [...base, ...APPS] : base
}

/** A thread session's tools by its kind: a project has memory_lookup, which knows the owner's switch, any other thread has memory_note_read. */
export function toolsForThread(tools: readonly Tool[], project: ProjectSettings | undefined): Tool[] {
  if (!project) return tools.filter((t) => t.name !== memoryLookupTool.name)
  return tools
    .filter((t) => t.name !== memoryNoteReadTool.name)
    .map((t) =>
      t.name === readInboundTool.name
        ? { ...readInboundTool, instructions: projectInboundWords(readInboundTool.instructions ?? '') }
        : t,
    )
}

const LOCKED = new Set<string>(WORKER_THREAD_LOCKED_TOOLS)
const READERS = new Set<string>(READ_THREAD_TOOLS)
const SUB_POSTERS = new Set<string>(SUB_THREAD_POST_TOOLS)

/**
 * A worker may only touch its own thread, plus, as a parent's lead, the sub-threads it answers (posting) or every
 * sub-thread under it (reading) and a thread the owner linked (reading; read_thread then notes outside text). The error names the threads it may use and no other.
 */
function workerRefusal(ctx: BridgeContext, name: string, args: Record<string, unknown>): ToolResult | undefined {
  const own = ctx.worker?.thread
  if (!own) return undefined
  ctx.config.refresh()
  if (LOCKED.has(name) && threadSessionMode(ctx.config.config, own) !== 'dedicated')
    return fail(`Thread "${own}" no longer has its own session; the main session answers it now. Stop here.`)
  const asked = typeof args.thread_id === 'string' ? args.thread_id : args.chat_id
  const reads = READERS.has(name)
  const valid = reads
    ? leadReadThreads(ctx.config.config, own)
    : SUB_POSTERS.has(name) || (name === 'handoff' && typeof args.to_thread_id === 'string')
      ? leadPostThreads(ctx.config.config, own)
      : [own]
  const subs = valid.length > 1 ? ` and in its sub-threads (${reads ? 'to read' : 'to answer the owner'})` : ''
  // a thread the owner linked in a message this session read is open to it for reading; main's front doors never are
  const linked =
    reads &&
    typeof asked === 'string' &&
    !valid.includes(asked) &&
    canBeDedicated(ctx.config.config, asked) &&
    workerStoreOf(ctx).ownerLinkedThread(own, asked)
  if (LOCKED.has(name) && asked !== undefined && !linked && !valid.includes(String(asked)))
    return fail(
      `This session belongs to thread "${own}" and can only post there${subs}. Valid thread ids: ${valid.join(', ')}`,
    )
  if (LOCKED.has(name) && asked === undefined)
    return fail(`thread_id is required. Valid thread ids: ${valid.join(', ')}`)
  // cards: only what this session raised, checked before anything touches the shared ledger
  const raised = (id: unknown) =>
    typeof id !== 'string' || !ctx.ledger.get(id) || workerStoreOf(ctx).cardRaiser(id) === own
  if (name === 'card_result' && !raised(args.card_id))
    return fail(`card ${args.card_id} was not raised by this session`)
  if (name === 'card' && !raised(args.supersedes)) return fail(`card ${args.supersedes} was not raised by this session`)
  return undefined
}

/** Headless processes (scheduled `claude -p` jobs) get the rows marked `headless` in AGENT_TOOLS. */
const HEADLESS_OK = new Set<string>(HEADLESS_BRIDGE_TOOLS)

/** Inputs the tool does not list (at most five, each cut): a slip like `file` for `files` would otherwise be dropped and the call look done. The mod's tools may be newer than the bridge and keep taking what they are sent; the thread is named by every tool's own check, so `thread_id` and `chat_id` are always let through. */
function unknownInputs(tool: Tool, name: string, args: Record<string, unknown>): string[] {
  if (AGENT_TOOLS[name]?.group === 'mod') return []
  const known = tool.inputSchema.properties ?? {}
  return Object.keys(args)
    .filter((k) => k !== 'thread_id' && k !== 'chat_id' && !Object.hasOwn(known, k))
    .slice(0, 5)
    .map((k) => k.slice(0, 64))
}

export async function callTool(ctx: BridgeContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = toolsFor(ctx.env).find((t) => t.name === name)
  if (!tool) return fail(`unknown tool ${name}`)
  if (ctx.worker) {
    const refused = workerRefusal(ctx, name, args)
    if (refused) return refused
  } else if ((ctx.mode === 'headless' || ctx.superseded) && (tool.liveOnly || !HEADLESS_OK.has(name))) {
    return fail(
      `${name} needs a live session (TALOS_APP_BRIDGE=1); in headless mode (or while another bridge owns the key) use reply, attach, card or list_threads`,
    )
  }
  const unknown = unknownInputs(tool, name, args)
  if (unknown.length) {
    // the reply's own handler does not run, so the text that was being written is taken back here (#1720)
    const thread = args.thread_id ?? args.chat_id
    if (name === 'reply') ctx.session?.noteReplyRefused(typeof thread === 'string' ? thread : undefined)
    const listed = Object.keys(tool.inputSchema.properties ?? {})
    return fail(
      `Nothing was done. Unknown input ${unknown.map((k) => `"${k}"`).join(', ')}. This tool takes: ${listed.join(', ') || 'no inputs'}`,
    )
  }
  // After the fence, and never able to fail the call: Main calling a tool is Main reading (status.json's unseen_oldest_at).
  // Some contexts (tests' fakes) carry no tracker.
  if (!ctx.worker) ctx.seen?.toolCalled()
  try {
    return await tool.handler(ctx, args)
  } catch (e) {
    return fail((e as Error).message)
  }
}
