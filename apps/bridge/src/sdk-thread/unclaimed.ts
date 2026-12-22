// A pointer turn that ended without the message being picked up, found from the stream alone (the runner's onMessage): the session
// was refused one of the talos-app channel tools, or it never called the inbox read at all. Without this the only sign is the router's
// own deadline, minutes later, when Main answers instead. Only tool NAMES are looked at, kept and audited: never an input, a result or
// the message text.
import { limitFromEvent, rememberLimit, type UsageLimitHit } from '../router/stop-reason-words.ts'
import { CHANNEL_TOOLS } from '../supervisor/worker-allow.ts'
import type { SdkMessage } from './port.ts'
import { initCommandNames } from './slash.ts'

const [READ_INBOUND, REPLY] = CHANNEL_TOOLS as readonly [string, string]

/** What one turn showed so far: the tools it called, each call's id and tool in call order, and the ids of the calls that came back without an error. */
export type TurnSeen = {
  tools: string[]
  calls?: Record<string, string>
  order?: string[]
  okIds?: string[]
  limit?: UsageLimitHit
}

/** Notes, for one root message, which tool each call id belongs to and which tool had a call answered without an error (names and ids only). */
export function noteToolOutcomes(seen: TurnSeen, m: SdkMessage): void {
  const content = (m.message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return
  for (const b of content) {
    const x = b as { type?: unknown; id?: unknown; name?: unknown; tool_use_id?: unknown; is_error?: unknown } | null
    if (m.type === 'assistant' && x?.type === 'tool_use' && typeof x.id === 'string' && typeof x.name === 'string') {
      seen.calls = { ...seen.calls, [x.id]: x.name }
      seen.order = [...(seen.order ?? []), x.id]
    } else if (
      m.type === 'user' &&
      x?.type === 'tool_result' &&
      x.is_error !== true &&
      typeof x.tool_use_id === 'string'
    ) {
      seen.okIds = [...(seen.okIds ?? []), x.tool_use_id]
    }
  }
}

/**
 * What a root message adds to the record: the tools an assistant message calls, and the command names of a `commands_changed` push
 * (it replaces the list, so a lookup that fails later still knows the newest names, slash.ts).
 */
export function noteRoot(
  rec: { seen: TurnSeen; initCommands: string[]; lastLimit?: UsageLimitHit },
  m: SdkMessage,
  nowMs = Date.now(),
): void {
  rec.seen.tools.push(...toolsCalled(m))
  rec.seen.limit = limitFromEvent(m) ?? rec.seen.limit
  rec.lastLimit = rememberLimit(rec.lastLimit, m, nowMs) // the CLI says a limit once; the next message's result still needs it
  noteToolOutcomes(rec.seen, m)
  if (m.type === 'system' && m.subtype === 'commands_changed' && Array.isArray(m.commands))
    rec.initCommands = initCommandNames(m.commands.map((c: { name?: unknown } | null) => c?.name))
}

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

/** Did a call of the same tool, made after this refused call, come back without an error? (by id only; an id the turn never saw: not forgiven) */
function retriedAfter(seen: TurnSeen, one: { tool_name: string; tool_use_id?: unknown }): boolean {
  const at = typeof one.tool_use_id === 'string' ? (seen.order?.indexOf(one.tool_use_id) ?? -1) : -1
  if (at < 0) return false
  return (seen.order ?? []).some((id, k) => k > at && seen.calls?.[id] === one.tool_name && seen.okIds?.includes(id))
}

/** The result's refusals that are not retried: the names of the talos-app channel tools among them, each judged by its own entry. */
function standingDenials(seen: TurnSeen, result: SdkMessage): string[] {
  const d = (result as { permission_denials?: unknown }).permission_denials
  const entries = Array.isArray(d) ? (d as Array<{ tool_name?: unknown; tool_use_id?: unknown } | null>) : []
  return entries.flatMap((x) => {
    const name = x?.tool_name
    if (typeof name !== 'string' || (name !== READ_INBOUND && name !== REPLY)) return []
    return retriedAfter(seen, { tool_name: name, tool_use_id: x?.tool_use_id }) ? [] : [name]
  })
}

export type Unclaimed = { reason: 'denied' | 'no_read'; denied: string[]; tools: string[]; line: string }

/** A turn that ended unclaimed: the audit line (tool names only), then its words to the owner. */
export function reportUnclaimed(
  audit: (event: string, fields: Record<string, string>) => void,
  thread: string,
  u: Unclaimed,
  say: (line: string) => void,
): void {
  audit('sdk_turn_unclaimed', { thread, reason: u.reason, denied: u.denied.join(','), tools: u.tools.join(',') })
  say(u.line)
}

/**
 * Did the turn that `result` ends leave its message unclaimed? Yes when a talos-app tool was refused, or when it was a pointer turn
 * and the inbox read was never called. Null when it went as it should.
 */
export function judgeTurn(seen: TurnSeen, result: SdkMessage, pointerTurn: boolean): Unclaimed | null {
  const denied = standingDenials(seen, result) // a later call of the same tool that went through: the refusal was not the end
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
