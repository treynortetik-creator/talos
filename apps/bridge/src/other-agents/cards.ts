// The one card another agent's request becomes: shown through the two doors Claude's asks take (sdk-thread/ask-wire.ts), so the same card,
// proof, time limit and withdrawal apply. Only the owner's own yes is a yes, for this one time. A call the card can't show whole gets none.
import { randomUUID } from 'node:crypto'
import type { CanUseTool, Options } from '@anthropic-ai/claude-agent-sdk'
import { HUB_PERM_NOTE_MAX, type PermissionOpensT, permissionHiddenReasons } from '@talos-app/protocol'
import { renderHookCall } from '../permission/hook-render.ts'

type Json = Record<string, unknown>

/** The thread's own doors to the owner (ask-wire.ts askCallbacks). */
export type AgentAsks = Required<Pick<Options, 'canUseTool' | 'onElicitation'>>

export const quoted = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

/** What the card shows, as the call Claude would make for it. */
export type Call = [tool: string, input: Json]

export const TOO_LONG =
  'It is too long to show the owner whole, so they were not asked. Make it smaller: do it in short steps.'
/** Would the card show all of this call, with the longest words beside it? */
export function shownWhole([tool, input]: Call): boolean {
  const call = renderHookCall(tool, input)
  const description = 'x'.repeat(HUB_PERM_NOTE_MAX)
  const request = { request_id: '', tool_name: tool, description, input_preview: call?.preview ?? '' }
  return call !== undefined && permissionHiddenReasons(request).length === 0
}

/** The owner's answer to one call: yes, or the words of the no. `opened`: what the yes opens, on the card's face. */
export async function askCard(
  asks: AgentAsks,
  signal: AbortSignal,
  [tool, input]: Call,
  o: { agent: string; reason?: unknown; opened?: PermissionOpensT | null },
): Promise<{ yes: true } | { yes: false; message?: string }> {
  const { agent, reason, opened } = o
  const options = {
    signal,
    toolUseID: `${agent}-${randomUUID()}`,
    suppressAlwaysAllowRule: true,
    ...(opened ? { opens: opened } : {}),
    ...(typeof reason === 'string' && reason.trim() ? { decisionReason: reason.trim().replace(/\.+$/, '') } : {}),
  } as Parameters<CanUseTool>[2]
  const got = await asks.canUseTool(tool, input, options)
  if (got?.behavior === 'allow') return { yes: true }
  return { yes: false, ...(got ? { message: got.message } : {}) }
}
