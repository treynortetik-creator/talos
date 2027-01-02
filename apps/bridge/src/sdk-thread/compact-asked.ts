// The compactions the owner asked an SDK thread for, until the turn that runs each one ends: then one line says how it went. One the
// session makes by itself, or before sleep, is never in here.
import type { SdkMessage, SdkQuery } from './port.ts'
import { SLASH_WORDS } from './slash.ts'
import { fromJob } from './steer.ts'

export type CompactEnd = { done: boolean; postTokens?: number; tooShort?: true }

/** Claude Code's own reason, in the SDK's messages and on a terminal's screen. */
export const TOO_SHORT = /Not enough messages to compact/

export const compactEndWords = (end: CompactEnd, percent: number | undefined) => {
  if (!end.done && end.tooShort) return SLASH_WORDS.compactTooShort
  if (!end.done) return "Compacting didn't work."
  return percent === undefined ? 'Compacted.' : `Compacted. This chat is ${percent}% full now.`
}

export class CompactAsked {
  /** Tied to the query it was typed into: a session that restarts or stops takes it along. */
  private readonly asked = new Map<string, CompactEnd & { q: SdkQuery; failed?: true; stopped?: true }>()

  ask(thread: string, q: SdkQuery): void {
    this.asked.set(thread, { q, done: false })
  }

  /** The owner stopped the turn that runs: a compaction it cut says nothing more. */
  stopped(thread: string): void {
    const a = this.asked.get(thread)
    if (a) a.stopped = true
  }

  /** One message of `thread`'s query `q`: at the end of the turn that was asked for, how it went. */
  hear(thread: string, q: SdkQuery | null, m: SdkMessage): CompactEnd | undefined {
    const a = this.asked.get(thread)
    if (!a || a.q !== q || m.parent_tool_use_id != null) return
    if (m.type === 'system' && m.subtype === 'compact_boundary') {
      a.done = true
      a.postTokens = (m as { compact_metadata?: { post_tokens?: number } }).compact_metadata?.post_tokens
    } else if (m.type === 'system' && (m as { compact_result?: string }).compact_result === 'failed') a.failed = true
    const { compact_error, result, errors, message } = m as Record<string, unknown>
    // a background job's own words are not the compaction's reason
    if (!fromJob(m) && TOO_SHORT.test(JSON.stringify([compact_error, result, errors, message]))) a.tooShort = true
    if (m.type !== 'result' || fromJob(m)) return // a background job's own turn may end before this one starts
    this.asked.delete(thread)
    // a turn that was cut short before either says nothing
    if (a.stopped && !a.done) return
    if (a.done || a.tooShort || a.failed || m.subtype === 'success') return a
  }
}
