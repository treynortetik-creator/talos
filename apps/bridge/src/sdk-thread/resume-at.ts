// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)

import { constants } from 'node:fs'
import { type FileHandle, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { forkSession, getSessionMessages, type Options, type SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { writeFileAtomic } from '../fsutil.ts'
import { findTranscript } from '../session-transcript.ts'
import { newNonce } from '../worker-lifecycle/index.ts'
import { childConfigDir } from './checks.ts'
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { isUuid, withSessionId } from './runner-util.ts'
import { launchChanged } from './session-launch.ts'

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
  readonly isQueuedCommand?: unknown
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
  // A steer taken mid-turn is stored only as a queued_command attachment, so the CLI cannot resume at it.
  // Ported from t3code 756baf87a (MIT, Copyright (c) 2026 T3 Tools Inc.).
  if (end < messages.length) while (end > 0 && messages[end - 1]!.isQueuedCommand === true) end--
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

async function boundaryEntries(path: string, maxBytes = MAX_BOUNDARY_BYTES): Promise<SessionStoreEntry[]> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) return []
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

// The inbox tool saves the original Talos message IDs in Claude's transcript. A batch is
// one native message, so only its last item has a point that keeps no later inbox item.
function ownerMessageBoundary(history: readonly unknown[], thread: string, messageId: string): string | undefined {
  const inboxCalls = new Set<string>()
  for (const row of history) {
    if (!isClaudeTranscriptConversationLine(row) || !Array.isArray(row.message.content)) continue
    for (const block of row.message.content) {
      if (!isRecord(block)) continue
      if (block.type === 'tool_use' && block.name === 'mcp__talos-app__read_inbound' && typeof block.id === 'string')
        inboxCalls.add(block.id)
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || !inboxCalls.has(block.tool_use_id))
        continue
      const content = block.content
      const text = Array.isArray(content) && content.length === 1 && isRecord(content[0]) ? content[0].text : content
      if (typeof text !== 'string') continue
      let batch: unknown
      try {
        batch = JSON.parse(text)
      } catch {
        continue
      }
      if (!isRecord(batch) || !Array.isArray(batch.messages)) continue
      const last = batch.messages.at(-1)
      if (isRecord(last) && isRecord(last.meta) && last.meta.thread_id === thread && last.meta.message_id === messageId)
        return row.uuid
    }
  }
}

export async function forkAtOwnerMessage(
  cwd: string,
  sessionId: string,
  configDir: string,
  thread: string,
  messageId: string,
): Promise<string | undefined> {
  const path = findTranscript(cwd, sessionId, configDir)
  if (!path) return undefined
  const entries = await boundaryEntries(path, CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES)
  const sessionStore = {
    load: async () => entries,
    async append(key: { sessionId: string }, forked: SessionStoreEntry[]) {
      writeFileAtomic(
        join(dirname(path), `${key.sessionId}.jsonl`),
        `${forked.map((row) => JSON.stringify(row)).join('\n')}\n`,
        0o600,
      )
    },
  }
  const options = { dir: cwd, sessionStore }
  const history = await getSessionMessages(sessionId, options)
  // a compacted history starts at the summary: a message from before it is found in the file itself
  const boundary = ownerMessageBoundary(history, thread, messageId) ?? ownerMessageBoundary(entries, thread, messageId)
  if (!boundary) return undefined
  return (await forkSession(sessionId, { ...options, upToMessageId: boundary })).sessionId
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

export function applySavedResumeBoundary(
  options: Options,
  cwd: string,
  port: Pick<SdkThreadPort, 'audit'>,
  thread: string,
) {
  const configDir = childConfigDir(options.env ?? {})
  if (!options.resume || !isUuid(options.resume) || !configDir) return
  return savedResumeBoundary(cwd, options.resume, configDir)
    .then((boundary) => {
      if (boundary) options.resumeSessionAt = boundary
    })
    .catch(() => port.audit('sdk_resume_boundary_unreadable', { thread }))
}

export type RewindRequest = { controlId: string; messageId: string; deadline: number }

export async function rewindStoredThread(
  rec: Rec,
  port: SdkThreadPort,
  { controlId, messageId, deadline }: RewindRequest,
  runner: { park(threadId: string, why: 'owner'): Promise<unknown> },
  save: () => boolean,
): Promise<void> {
  if (rec.rewindResult?.id === controlId) return
  const thread = port.threads()?.find((entry) => entry.id === rec.id)
  if (!thread) return
  const finish = (text: string, sessionId?: string) => {
    const before = rec.entry
    const previousResult = rec.rewindResult
    if (sessionId) rec.entry = { ...withSessionId(rec.entry, sessionId), turn_session: sessionId }
    rec.rewindResult = { id: controlId, ok: sessionId !== undefined, text }
    if (!save()) {
      rec.entry = before
      rec.rewindResult = previousResult
    }
  }
  if (rec.beginning || rec.owed || !['idle', 'parked', 'off'].includes(rec.state)) {
    finish('The agent is still working. Let it finish or stop it, then try again.')
    return
  }
  const source = rec.entry.session_id
  const env = port.loginEnv()
  if (!source || !env || !isUuid(source) || launchChanged(rec, thread)) {
    finish('This message has no saved point to go back to.')
    return
  }
  const plan = port.plan({
    thread,
    sessionId: source,
    resume: true,
    // planned only to find the config folder, never launched: port.nonce() would replace a running session's proof
    nonce: newNonce(),
    baseEnv: env,
    sdk: true,
  })
  const configDir = 'refused' in plan ? null : childConfigDir(plan.launch.env)
  if (!configDir) {
    finish('The computer could not open this saved conversation.')
    return
  }
  try {
    const turn = rec.lastTurnStart
    const fork = await forkAtOwnerMessage(thread.cwd, source, configDir, rec.id, messageId)
    if (!fork) {
      finish('This message has no saved point to go back to.')
      return
    }
    if (rec.lastTurnStart === turn && rec.state === 'idle') await runner.park(rec.id, 'owner')
    if (port.clock.now() >= deadline) return
    if (
      rec.beginning ||
      rec.owed ||
      rec.child ||
      rec.q ||
      rec.lastTurnStart !== turn ||
      rec.entry.session_id !== source
    ) {
      finish('The conversation changed while rewinding. Try again.')
      return
    }
    finish('Chat rewound. Send a message to continue from here.', fork)
  } catch {
    finish('The computer could not rewind this conversation.')
  }
}
