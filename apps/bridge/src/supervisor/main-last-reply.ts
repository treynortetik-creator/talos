// Ends a turn of Main on the SDK right after the reply the agent marked as its last (`reply` with `last`), so the request that would only
// write a closing text nobody reads is not made (TALOS_APP_MAIN_FEWER_REQUESTS=both or last; off by default,
// because Claude Code runs no Stop hook after such an end: main-stop-hooks.ts sees to what they do). Claude Code's PostToolBatch hook is asked
// once after all calls of a step and may stop the turn before the next request. Any doubt means the turn goes on, as it does today.
import type { Options, PostToolBatchHookInput } from '@anthropic-ai/claude-agent-sdk'
import { CONFIRMED_NOTE } from '../main-wake.ts'
import { olderVersion } from '../sdk-thread/checks.ts'
import type { SdkMessage } from '../sdk-thread/port.ts'

/** Before this Claude Code a resumed conversation could run a turn again that a hook had ended. An unknown version counts as older. */
const MIN_CLAUDE = '2.1.323'
/** Stays in the conversation: short, and always the same. */
const STOP_TEXT = 'Talos: that was the last reply of this turn.'

/** The words of a tool's result, however Claude Code hands them over; undefined for anything that is not only text. */
function textOf(response: unknown): string | undefined {
  if (typeof response === 'string') return response
  const blocks = Array.isArray(response) ? response : (response as { content?: unknown } | null | undefined)?.content
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks) || !blocks.every((b) => b?.type === 'text' && typeof b.text === 'string')) return undefined
  return blocks.map((b) => b.text).join('\n')
}

/** Sent, and nothing in the result the agent has to act on (no audio, a command in the text, a reply that only waits in the outbox). */
const plainlySent = (response: unknown): boolean => {
  const [status, ...notes] = (textOf(response) ?? '').split('\n')
  return /^sent \(id: [^\s)]+\)$/.test(status ?? '') && notes.every((n) => n === CONFIRMED_NOTE)
}

/** The step was the last reply and nothing else but replies and confirmations. */
export function endsWithLastReply(calls: PostToolBatchHookInput['tool_calls']): boolean {
  let last = false
  for (const c of calls) {
    if (c.tool_name === 'mcp__talos-app__reply') {
      if (!plainlySent(c.tool_response)) return false
      last = (c.tool_input as { last?: unknown } | null)?.last === true
    } else if (c.tool_name === 'mcp__talos-app__read_inbound') {
      if (!textOf(c.tool_response)?.startsWith('{"messages":[],')) return false
    } else return false
  }
  return last
}

export class MainLastReply {
  private on = false
  private version: string | undefined
  /** The hook ended the running turn and its result is not here yet: a new message waits for that, or it could be taken and never read. */
  ending = false
  constructor(private readonly audit: (event: string, fields?: Record<string, string>) => void) {}

  /** `quiet`: the running turn is the owner's, of the child these options start, and nothing waits or is on its way. */
  watch(options: Options, on: boolean, quiet: () => boolean): void {
    this.on = on
    this.ending = false
    this.version = undefined
    if (!on) return
    options.hooks = {
      ...options.hooks,
      PostToolBatch: [
        ...(options.hooks?.PostToolBatch ?? []),
        {
          hooks: [
            async (input) => {
              if (input.hook_event_name !== 'PostToolBatch' || input.agent_id !== undefined) return {}
              if (!this.version || olderVersion(this.version, MIN_CLAUDE)) return {}
              if (!endsWithLastReply(input.tool_calls) || !quiet()) return {}
              this.ending = true
              return { continue: false, stopReason: STOP_TEXT }
            },
          ],
        },
      ],
    }
  }

  /** Every message of the child. */
  message(m: SdkMessage): void {
    if (!this.on || m.parent_tool_use_id != null) return
    if (m.type === 'system' && m.subtype === 'init') {
      const v = (m as { claude_code_version?: unknown }).claude_code_version
      this.version = typeof v === 'string' ? v : undefined
    }
    if (m.type === 'assistant' || m.type === 'stream_event') this.ending = false // it went on all the same
  }

  /** The result of the owner's turn. One we ended here is a finished turn, whatever name Claude Code gives that end. */
  result<M extends SdkMessage>(m: M): M {
    const ended = this.ending && (m as { terminal_reason?: unknown }).terminal_reason === 'hook_stopped'
    this.ending = false
    if (!ended) return m
    this.audit('main_ended_at_last_reply', { subtype: String(m.subtype) })
    return { ...m, subtype: 'success', is_error: false, errors: undefined }
  }
}
