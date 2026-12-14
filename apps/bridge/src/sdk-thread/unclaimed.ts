// A pointer turn that ended without the message being picked up, found from the stream alone (the runner's onMessage): the session
// was refused one of the talos-app channel tools, or it never called the inbox read at all. Without this the only sign is the router's
// own deadline, minutes later, when Main answers instead. Only tool NAMES are looked at, kept and audited: never an input, a result or
// the message text.
import { CHANNEL_TOOLS } from '../supervisor/worker-allow.ts'
import type { SdkMessage } from './port.ts'
import { deniedToolNames } from './trace.ts'

const [READ_INBOUND, REPLY] = CHANNEL_TOOLS as readonly [string, string]

/** What one turn showed so far: the tools it called. */
export type TurnSeen = { tools: string[] }

/** The names of the tools an assistant message calls (none for any other message). */
export function toolsCalled(m: SdkMessage): string[] {
  if (m.type !== 'assistant') return []
  const content = (m.message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return []
  return content.flatMap((b) => {
    const x = b as { type?: unknown; name?: unknown } | null
    return x?.type === 'tool_use' && typeof x.name === 'string' ? [x.name] : []
  })
}

export type Unclaimed = { reason: 'denied' | 'no_read'; denied: string[]; tools: string[]; line: string }

/**
 * Did the turn that `result` ends leave its message unclaimed? Yes when a talos-app tool was refused, or when it was a pointer turn
 * and the inbox read was never called. Null when it went as it should.
 */
export function judgeTurn(seen: TurnSeen, result: SdkMessage, pointerTurn: boolean): Unclaimed | null {
  const denied = deniedToolNames(result as Record<string, unknown>).filter((n) => n === READ_INBOUND || n === REPLY)
  const tools = [...new Set(seen.tools)]
  const base = 'The thread’s session finished without picking up the message'
  if (denied.length > 0) {
    const what = denied.includes(REPLY) && !denied.includes(READ_INBOUND) ? 'the reply tool' : 'the inbox tool'
    return { reason: 'denied', denied, tools, line: `${base} (${what} was refused).` }
  }
  if (pointerTurn && !seen.tools.includes(READ_INBOUND))
    return { reason: 'no_read', denied, tools, line: `${base} (it never opened the inbox).` }
  return null
}
/** A message Claude sends while idle that begins a turn by itself (a background task ended). A transcript-only user message (shouldQuery false) does not (#1071). */
export function startsTurn(m: { type: string }): boolean {
  if (m.type === 'assistant' || m.type === 'stream_event') return true
  return m.type === 'user' && (m as { shouldQuery?: boolean }).shouldQuery !== false
}
