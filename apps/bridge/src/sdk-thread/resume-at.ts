// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)

import { constants } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { getSessionMessages, type SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { findTranscript } from '../session-transcript.ts'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function isClaudeTranscriptConversationLine(entry: unknown): entry is ClaudeHistoryMessage & Record<string, unknown> {
  if (!isRecord(entry) || typeof entry.uuid !== 'string' || !isRecord(entry.message)) return false
  const content = entry.message.content
  return (
    (entry.type === 'assistant' && Array.isArray(content)) ||
    (entry.type === 'user' && (Array.isArray(content) || typeof content === 'string'))
  )
}

interface ClaudeHistoryMessage {
  readonly type: string
  readonly uuid: string
  readonly message: { readonly content: unknown; readonly model?: unknown }
}

// The placeholder reply the CLI records for a failed request.
export function claudeHistoryEndsOnFailedRequest(messages: ReadonlyArray<ClaudeHistoryMessage>): boolean {
  return isFailedRequest(messages.at(-1))
}

function isFailedRequest(last: ClaudeHistoryMessage | undefined): boolean {
  return last?.type === 'assistant' && last.message.model === '<synthetic>'
}

// Claude's interactive reply-on-resume removes native abort rows before querying the saved history.
function claudeMessagesBeforeTrailingAborts(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
  end = messages.length,
): number {
  let toolInterrupted = false
  while (end > 0) {
    const message = messages[end - 1]!
    const content = message.message.content
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    if (message.type !== 'user' || !Array.isArray(blocks) || blocks.length === 0) break
    const stop = blocks.every(
      (block: unknown) =>
        isRecord(block) &&
        block.type === 'text' &&
        (block.text === '[Request interrupted by user]' || block.text === '[Request interrupted by user for tool use]'),
    )
    if (stop) {
      toolInterrupted ||= blocks.some(
        (block: unknown) => isRecord(block) && block.text === '[Request interrupted by user for tool use]',
      )
      end--
      continue
    }
    if (
      toolInterrupted &&
      blocks.every(
        (block: unknown) =>
          isRecord(block) &&
          block.type === 'tool_result' &&
          block.is_error === true &&
          typeof block.content === 'string' &&
          block.content.startsWith("The user doesn't want to proceed with this tool use."),
      )
    ) {
      end--
      continue
    }
    break
  }
  return end
}

export function claudeResumeSessionAt(messages: ReadonlyArray<ClaudeHistoryMessage>): string | undefined {
  let end = claudeMessagesBeforeTrailingAborts(messages)
  // Talos pins failed requests to the preceding message instead of setting CLI resume flags.
  while (end > 0 && isFailedRequest(messages[end - 1])) {
    end = claudeMessagesBeforeTrailingAborts(messages, end - 1)
  }
  return end === messages.length ? undefined : messages[end - 1]?.uuid
}

// Boundary selection runs on every resume. Leave large histories to the CLI's own reader.
const MAX_BOUNDARY_BYTES = 2 * 1024 * 1024

async function readRange(file: FileHandle, start: number, length: number): Promise<string> {
  const bytes = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, start + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return bytes.toString('utf8', 0, offset)
}

async function boundaryEntries(path: string): Promise<SessionStoreEntry[]> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_BOUNDARY_BYTES) return []
    const entries: SessionStoreEntry[] = []
    for (const line of (await readRange(file, 0, stat.size)).split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row && typeof row.type === 'string') entries.push(row)
      } catch {
        // The writer can be killed mid-line. Later complete entries still contribute to the chain.
      }
    }
    return entries
  } finally {
    await file.close()
  }
}

// The supervisor and child may have different Claude config directories. Give the SDK the
// child's transcript so its history reader follows the same parent UUID chain as resume.
export async function savedResumeBoundary(
  cwd: string,
  sessionId: string,
  configDir: string,
): Promise<string | undefined> {
  const path = findTranscript(cwd, sessionId, configDir)
  if (!path) return undefined
  const history = await getSessionMessages(sessionId, {
    dir: cwd,
    sessionStore: {
      load: () => boundaryEntries(path),
      async append() {
        throw new Error('Session history is read-only')
      },
    },
  })
  return claudeResumeSessionAt(history.flatMap((row) => (isClaudeTranscriptConversationLine(row) ? [row] : [])))
}

// Transcript lines can exceed 100 KB; the tail only has to reach this process's last message.
const CLAUDE_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024
// A long terminal exchange pushes that message out of the tail; one wider read looks for it.
const CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES = 32 * 1024 * 1024

/** Whether a live process missed messages a terminal `claude --resume` appended to its session.
 * Anchors on the last message the process emitted; Claude flushes the file after streaming, so
 * an emitted message can be missing from it. Lines with no anchor before them prove nothing:
 * they can all predate the process, so the answer is undefined. */
function claudeTranscriptHasUnseenMessages(
  lines: ReadonlyArray<string>,
  emittedUuids: ReadonlySet<string>,
): boolean | undefined {
  let anchored = false
  let unseen: Array<ClaudeHistoryMessage> = []
  for (const line of lines) {
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!isClaudeTranscriptConversationLine(entry)) continue
    const uuid = entry.uuid
    if (emittedUuids.has(uuid)) {
      anchored = true
      unseen = []
      continue
    }
    if (entry.isSidechain === true || entry.isMeta === true || entry.isCompactSummary === true) {
      continue
    }
    if (anchored) unseen.push({ type: entry.type, uuid, message: { content: entry.message.content } })
  }
  return anchored ? claudeMessagesBeforeTrailingAborts(unseen) > 0 : undefined
}

export async function transcriptHasUnseenMessages(path: string, emittedUuids: ReadonlySet<string>): Promise<boolean> {
  if (emittedUuids.size === 0) return false
  try {
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      for (const limit of [CLAUDE_TRANSCRIPT_TAIL_BYTES, CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES]) {
        const start = Math.max(0, size - limit)
        const lines = (await readRange(file, start, size - start)).split('\n')
        lines.pop() // Claude may still be writing the last line.
        if (start > 0) lines.shift()
        const missed = claudeTranscriptHasUnseenMessages(lines, emittedUuids)
        if (missed !== undefined) return missed
        if (start === 0) break
      }
    } finally {
      await file.close()
    }
  } catch {
    // A missing or unreadable transcript cannot establish that another process wrote to it.
  }
  return false
}

const CONVERSATION_NOT_FOUND = 'No conversation found with session ID:'

export class ClaudeConversationNotFoundError extends Error {
  override name = 'ClaudeConversationNotFoundError'

  static from(cause: unknown, answered: boolean, stderrTail: string, resultErrors: readonly string[]) {
    if (
      resultErrors.some((error) => error.startsWith(CONVERSATION_NOT_FOUND)) ||
      (!answered && stderrTail.includes(CONVERSATION_NOT_FOUND))
    ) {
      return new ClaudeConversationNotFoundError('Claude Code could not find this conversation to resume.', { cause })
    }
    return undefined
  }
}
