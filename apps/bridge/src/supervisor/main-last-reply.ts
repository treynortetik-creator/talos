// Ends a turn of Main on the SDK right after the reply the agent marked as its last (`reply` with `last`), so the request that would only
// write a closing text nobody reads is not made (TALOS_APP_MAIN_FEWER_REQUESTS=first or off switches it off). Claude Code's PostToolBatch hook
// is asked once after all calls of a step and may stop the turn before the next request. Any doubt means the turn goes on.
// Claude Code runs no Stop hook after such an end (main-stop-hooks.ts sees to the ones in the settings), and three things hang on them:
// a `/goal` is judged there, the session's repeating jobs are reported there (cron-hook.ts), and the next message is suggested after them.
// So a turn ends here only after one of this child ended by itself since the last doubt, and with a goal only once Claude Code's own record
// says that it is over: a check that failed or timed out ends the turn like any other, with the goal still open. Threads on the SDK have the same, as a try (sdk-thread/launch-try.ts; the value `all`).
import { open } from 'node:fs/promises'
import type { Options, PostToolBatchHookInput } from '@anthropic-ai/claude-agent-sdk'
import { CONFIRMED_NOTE } from '../main-wake.ts'
import { olderVersion } from '../sdk-thread/checks.ts'
import type { SdkMessage } from '../sdk-thread/port.ts'
import { fromJob } from '../sdk-thread/steer.ts'

/** Before this Claude Code a resumed conversation could run a turn again that a hook had ended. An unknown version counts as older. */
const MIN_CLAUDE = '2.1.323'
/** Calls after which the turn ends by itself: they change the repeating jobs, or may bring a Stop hook of their own. */
const DOUBT = /^(Cron|ScheduleWakeup|Skill)/
/**
 * Stays in the conversation, always the same. The next message comes right behind it, in one block with the reply's result, whose "write
 * nothing" (CONFIRMED_NOTE) is not about that message.
 */
const STOP_TEXT = 'Talos: that reply ended your turn. What comes next is a new turn: answer it as usual.'

/** How much of the conversation's file is read, from its end, for the last word on the goal. */
const GOAL_TAIL_BYTES = 8 * 1024 * 1024

/** Is the session's goal over (met or cleared), as Claude Code wrote it down last? Undefined: no word on a goal there. Throws when it cannot be read. */
async function goalOver(transcript: string): Promise<boolean | undefined> {
  const file = await open(transcript)
  try {
    const { size } = await file.stat()
    const tail = Buffer.alloc(Math.min(size, GOAL_TAIL_BYTES))
    const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length)
    for (const line of tail.toString('utf8', 0, bytesRead).split('\n').reverse()) {
      if (!line.startsWith('{') || !line.includes('"goal_status"')) continue
      const row = JSON.parse(line) as { type?: unknown; attachment?: { type?: unknown; met?: unknown } }
      if (row.type === 'attachment' && row.attachment?.type === 'goal_status') return row.attachment.met === true
    }
    return undefined
  } finally {
    await file.close()
  }
}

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
  /** The Stop hooks ran in this turn; and a turn has ended after them, with nothing since that they must look at. */
  private hooksRan = false
  private usual = false
  /** `typed`: a goal was set here and must be known to be over; `unsure`: there may be one, the record tells; undefined: there is none. */
  private goal: 'typed' | 'unsure' | undefined
  /** The step at hand, and whether the agent wrote something beside its calls ("now I will ..."): then more may come. */
  private step: unknown
  private wrote = false
  /** The hook ended the running turn and its result is not here yet: a new message waits for that, or it could be taken and never read. */
  ending = false
  constructor(private readonly audit: (event: string, fields?: Record<string, string>) => void) {}

  /** `quiet`: the running turn is the owner's, of the child these options start, and nothing waits or is on its way. */
  watch(options: Options, on: boolean, quiet: () => boolean): void {
    this.on = on
    this.ending = false
    this.version = undefined
    this.goal = undefined
    this.doubt()
    if (!on) return
    options.hooks = {
      ...options.hooks,
      Stop: [
        ...(options.hooks?.Stop ?? []),
        {
          hooks: [
            async () => {
              this.hooksRan = true
              return {}
            },
          ],
        },
      ],
      PostToolBatch: [
        ...(options.hooks?.PostToolBatch ?? []),
        {
          hooks: [
            async (input) => {
              if (input.hook_event_name !== 'PostToolBatch' || input.agent_id !== undefined) return {}
              if (!this.version || olderVersion(this.version, MIN_CLAUDE)) return {}
              if (!this.usual || options.promptSuggestions) return {}
              if (this.wrote || !endsWithLastReply(input.tool_calls)) return {}
              if (this.goal && !(await this.noGoal(input.transcript_path))) return {}
              if (!quiet()) return {} // asked last: nothing may come in between
              this.ending = true
              return { continue: false, stopReason: STOP_TEXT }
            },
          ],
        },
      ],
    }
  }

  /** The next turn ends by itself: a command was typed (`line`; it may set a goal), or something ran that the Stop hooks have to see. */
  doubt(line = ''): void {
    this.hooksRan = false
    this.usual = false
    if (/^\/goal\s+(?!clear\s*$)\S/.test(line)) this.goal = 'typed'
    else this.goal ??= 'unsure'
  }

  private async noGoal(transcript: string): Promise<boolean> {
    const over = await goalOver(transcript).catch(() => false)
    if (over === false || (over === undefined && this.goal === 'typed')) return false
    this.goal = undefined
    return true
  }

  /** Every message of the child. */
  message(m: SdkMessage): void {
    if (!this.on) return
    const content = m.type === 'assistant' ? (m.message as { content?: unknown } | undefined)?.content : undefined
    if (Array.isArray(content) && content.some((b) => b?.type === 'tool_use' && DOUBT.test(b.name))) this.doubt()
    if (m.parent_tool_use_id != null) return
    if (m.type === 'system' && m.subtype === 'init') {
      const v = (m as { claude_code_version?: unknown }).claude_code_version
      this.version = typeof v === 'string' ? v : undefined
    }
    if (Array.isArray(content)) {
      const { id } = m.message as { id?: unknown } // one step comes in several messages with the same id
      if (id !== this.step) this.wrote = false
      this.step = id
      if (content.some((b) => b?.type === 'text' && b.text?.trim())) this.wrote = true
    }
    // a notice after the Stop hooks: one of them failed, or was overruled, so a goal may still be open
    if (m.type === 'system' && m.subtype === 'notification' && this.hooksRan) this.doubt()
    if (m.type === 'assistant' || m.type === 'stream_event') this.ending = false // it went on all the same
    if (m.type === 'result') {
      if (this.hooksRan && (m as { terminal_reason?: unknown }).terminal_reason === 'completed') this.usual = true
      this.hooksRan = false
    }
  }

  /** The result of the owner's turn. One we ended here is a finished turn, whatever name Claude Code gives that end. */
  result<M extends SdkMessage>(m: M): M {
    const ended = this.ending && (m as { terminal_reason?: unknown }).terminal_reason === 'hook_stopped'
    if (!ended && fromJob(m)) return m // a job's turn, not the one that was ended
    this.ending = false
    if (!ended) return m
    this.audit('main_ended_at_last_reply', { subtype: String(m.subtype) })
    return { ...m, subtype: 'success', is_error: false, errors: undefined }
  }
}
