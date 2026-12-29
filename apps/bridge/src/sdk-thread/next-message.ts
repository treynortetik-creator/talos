import { join } from 'node:path'
import type { Options, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { EXTERNAL_START, MsgId, PromptSuggestion, ThreadId } from '@talos-app/protocol'
import { readJsonFile } from '../fsutil.ts'
import { CONFIRMED_NOTE, firstRequestResult } from '../main-wake.ts'
import { type SdkInput, sdkInput } from './input.ts'
import { REPLY_TOOL } from './live-reply.ts'
import type { SdkMessage, SdkQuery } from './port.ts'
import { watchRules } from './rule-update.ts'
import { echoedUuids } from './steer.ts'
import { terminalStatusFromResult } from './stop-reason.ts'

export function claudeInput(
  home: string,
  options: Options,
  query: () => SdkQuery | null | undefined,
  thread?: string,
  agentDir?: unknown,
): SdkInput {
  watchRules(home, options, thread, agentDir)
  const enabled = () =>
    readJsonFile<{ prompt_suggestions?: boolean }>(join(home, 'config.json'))?.prompt_suggestions === true
  options.promptSuggestions = enabled()
  if (!options.promptSuggestions) return sdkInput()

  // An open chat can turn requests off through its session settings. Enabling them needs a new session.
  let stopping = false
  const checkOff = () => {
    if (stopping || enabled()) return
    const active = query()
    if (!active?.applyFlagSettings) return
    stopping = true
    void active.applyFlagSettings({ promptSuggestionEnabled: false }).catch(() => {
      stopping = false
    })
  }
  return sdkInput(new NextMessage(thread, checkOff))
}

type Turn = { uuid: string; thread: string; local: Set<string>; call?: string; reply?: string; completed?: string }

const allowed = new Set([
  REPLY_TOOL,
  'mcp__talos-app__memory_lookup',
  'mcp__talos-app__memory_note_read',
  ...'Read Glob Grep LS Bash Edit Write MultiEdit NotebookEdit ToolSearch TodoWrite'.split(' '),
])

// Each direct delivery names its own thread. The suggestion itself names only the session.
export class NextMessage {
  private turn: Turn | undefined

  constructor(
    private readonly dedicated?: string,
    private readonly checkOff?: () => void,
  ) {}

  private clear() {
    this.turn = undefined
  }

  start(uuid: string | undefined, content: unknown) {
    this.checkOff?.()
    this.clear()
    const result = typeof content === 'string' && firstRequestResult(content)
    if (!uuid || !result || result.includes(EXTERNAL_START)) return
    try {
      const { messages, already_handled_by_main } = JSON.parse(result)
      if (!Array.isArray(messages) || messages.length !== 1 || already_handled_by_main?.length) return
      const { meta } = messages[0]
      if (
        !ThreadId.safeParse(meta.thread_id).success ||
        (this.dedicated !== undefined && this.dedicated !== meta.thread_id) ||
        meta.trust !== 'owner' ||
        meta.kind !== 'text' ||
        meta.memory_path ||
        meta.file_path ||
        meta.share_source ||
        meta.redelivered ||
        (meta.reply_quote && meta.reply_author !== 'owner')
      )
        return
      this.turn = { uuid, thread: meta.thread_id, local: new Set() }
    } catch {
      // Unknown delivery.
    }
  }

  read(m: SdkMessage) {
    if (m.parent_tool_use_id != null) return this.clear()
    // A scheduled turn can start without a pushed message.
    const event = m.event as { type?: string; content_block?: { type?: string; name?: string } } | undefined
    if (m.type === 'stream_event' && event?.type === 'message_start') this.checkOff?.()
    const t = this.turn
    if (!t) return
    const block = event?.content_block
    if (
      (m.type === 'system' &&
        ['task_notification', 'task_started', 'compact_boundary', 'conversation_reset'].includes(m.subtype ?? '')) ||
      m.type === 'conversation_reset' ||
      m.type === 'attachment' ||
      (m.type === 'tool_progress' && !allowed.has((m as { tool_name?: string }).tool_name ?? '')) ||
      (block?.type?.includes('tool') && !allowed.has(block.name ?? ''))
    )
      return this.clear()
    if (t.completed) {
      // The SDK may announce idle between a result and its suggestion.
      if (
        m.type === 'rate_limit_event' ||
        (m.type === 'system' &&
          (m.subtype === 'status' ||
            (m.subtype === 'session_state_changed' && (m as { state?: unknown }).state === 'idle')))
      )
        return
      this.clear()
      if (m.type !== 'prompt_suggestion' || m.session_id !== t.completed || !t.reply) return
      const raw = (m as { suggestion?: unknown }).suggestion
      const text = PromptSuggestion.safeParse(raw)
      if (text.success) return { thread: t.thread, key: t.reply, suggestion: text.data }
      return
    }
    if (m.type === 'result') {
      const ids = echoedUuids(m)
      if (
        !t.reply ||
        !m.session_id ||
        terminalStatusFromResult(m as SDKResultMessage) !== 'completed' ||
        ids.length !== 1 ||
        ids[0] !== t.uuid
      )
        return this.clear()
      t.completed = m.session_id
      return
    }
    if (m.type !== 'assistant' && m.type !== 'user') return
    const content = (m.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return this.clear()
    for (const b of content) {
      if (m.type === 'assistant') {
        if (['text', 'thinking', 'redacted_thinking'].includes(b?.type)) continue
        if (b?.type !== 'tool_use' || typeof b.id !== 'string' || !allowed.has(b.name)) return this.clear()
        if (b.name !== REPLY_TOOL) {
          t.local.add(b.id)
          continue
        }
        if (t.call || (b.input?.thread_id ?? b.input?.chat_id) !== t.thread || b.input.silent || b.input.choices)
          return this.clear()
        t.call = b.id
      } else {
        if (b?.type !== 'tool_result') return this.clear()
        if (t.local.delete(b.tool_use_id)) {
          if (JSON.stringify(b.content)?.includes(EXTERNAL_START)) return this.clear()
          continue
        }
        if (!t.call || b.tool_use_id !== t.call || t.reply || b.is_error) return this.clear()
        if (Array.isArray(b.content) && b.content.length !== 1) return this.clear()
        const status = Array.isArray(b.content) ? b.content[0]?.text : b.content
        if (typeof status !== 'string') return this.clear()
        const [sent, ...notes] = status.split('\n')
        const id = /^sent \(id: ([^)]+)\)$/.exec(sent ?? '')?.[1]
        if (!id || !MsgId.safeParse(id).success || notes.some((n) => n !== CONFIRMED_NOTE)) return this.clear()
        t.reply = id
      }
    }
  }
}
