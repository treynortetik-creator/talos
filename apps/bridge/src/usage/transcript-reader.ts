// Ported from t3code apps/server/src/usage/usageTranscriptReader.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); WSL, zstd and the state codec dropped, the Claude line parser of t3code apps/server/src/provider/Drivers/claudeUsage.ts folded in, a line over the cap skipped and counted
import type { Dirent } from 'node:fs'
import { type FileHandle, open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** One transcript file and what a directory scan saw of it. */
export interface TranscriptFile {
  readonly path: string
  readonly size: number
  readonly mtimeMs: number
}

/** The four billed channels, named as scripts/spend.py names them. */
export interface Channels {
  readonly input: number
  readonly cacheNew: number
  readonly cacheRead: number
  readonly output: number
}

export interface UsageRecord {
  /** `messageId:requestId`, or null when the line names neither (it then has no identity to merge on). */
  readonly key: string | null
  readonly timestampMs: number
  readonly model: string
  readonly sessionId: string
  /** The `entrypoint` in force at this line: its own, else the last one an earlier line named. Null: none seen. */
  readonly entrypoint: string | null
  readonly tokens: Channels
}

/** What a resumed scan carries: the entrypoint in force at the resume offset. */
export interface ReaderState {
  readonly entrypoint: string | null
}

/** Resume only if the bytes before resumeOffset match the guard hash; a rewritten file would corrupt totals. */
export interface TranscriptPosition {
  readonly resumeOffset: number
  readonly guardLength: number
  readonly guardHash: number
  readonly state: ReaderState
}

export interface TranscriptParseResult {
  /** Committed lines, and the unterminated tail's records too: the ledger merges by max, so reading the tail twice counts once. */
  readonly records: readonly UsageRecord[]
  /** Lines over the size cap that were left out (never silently: the caller shows or logs the count). */
  readonly skippedLines: number
  readonly position: TranscriptPosition
  readonly resumed: boolean
}

export const GUARD_LENGTH = 64
/** A single line past this many bytes is left out and counted. */
export const MAX_LINE_BYTES = 64 * 1024 * 1024
const READ_CHUNK_BYTES = 256 * 1024
const NEWLINE = 0x0a
const CARRIAGE_RETURN = 0x0d
const STAT_CONCURRENCY = 32
const WALK_CONCURRENCY = 16
const SYNTHETIC_MODEL = '<synthetic>'

function fnv1a(buffer: Buffer): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < buffer.length; index += 1) {
    hash ^= buffer[index] as number
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/** A usage object's four channel counts, named as the ledger names them. */
export function channelsOf(u: Record<string, unknown>): Channels {
  return {
    input: tokenCount(u.input_tokens),
    cacheNew: tokenCount(u.cache_creation_input_tokens),
    cacheRead: tokenCount(u.cache_read_input_tokens),
    output: tokenCount(u.output_tokens),
  }
}

/** Skips every file that is not `.jsonl`; keeps readdir order, so the first copy of a shared line is the same each scan. */
export async function listTranscriptFiles(
  root: string,
  sinceMs: number,
): Promise<{ readonly files: readonly TranscriptFile[]; readonly failedPaths: number }> {
  let failedPaths = 0
  let reading = 0
  const waiting: Array<() => void> = []
  // Sibling directories are read together; each returns its own list so the result keeps readdir order.
  const walk = async (dir: string): Promise<readonly string[]> => {
    if (reading < WALK_CONCURRENCY) reading += 1
    else await new Promise<void>((resume) => waiting.push(resume))
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') failedPaths += 1
      return []
    } finally {
      // A waiting directory takes over this slot, so the count only drops when none waits.
      const next = waiting.shift()
      if (next === undefined) reading -= 1
      else next()
    }
    const found = await Promise.all(
      entries.map((entry) => {
        const child = join(dir, entry.name)
        if (entry.isDirectory()) return walk(child)
        return entry.name.endsWith('.jsonl') ? [child] : []
      }),
    )
    return found.flat()
  }
  const candidates = await walk(root)
  const found: Array<TranscriptFile | undefined> = Array.from({ length: candidates.length })
  const queue = candidates.entries()
  const statQueued = async (): Promise<void> => {
    for (const [index, path] of queue) {
      try {
        const stats = await stat(path)
        if (stats.mtimeMs >= sinceMs) found[index] = { path, size: stats.size, mtimeMs: stats.mtimeMs }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') failedPaths += 1
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, candidates.length) }, statQueued))
  return { files: found.filter((file): file is TranscriptFile => file !== undefined), failedPaths }
}

/**
 * The records one transcript line carries (Claude Code writes one line per content block of a message, each with the message's
 * usage, so a message repeats: the caller merges copies of one key by max per channel). Advisor-model iterations are not split out:
 * the message's own usage is what the owner is billed per thread here. `state` is updated with the line's `entrypoint`.
 */
export function parseClaudeLine(line: string, state: { entrypoint: string | null }): readonly UsageRecord[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const record = parsed as Record<string, unknown>
  if (typeof record.entrypoint === 'string') state.entrypoint = record.entrypoint
  if (record.type !== 'assistant') return []
  const message = record.message
  if (typeof message !== 'object' || message === null) return []
  const m = message as Record<string, unknown>
  const usage = m.usage
  if (typeof usage !== 'object' || usage === null) return []
  const u = usage as Record<string, unknown>
  const timestampMs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
  if (Number.isNaN(timestampMs)) return []
  const model = typeof m.model === 'string' ? m.model : ''
  if (model === SYNTHETIC_MODEL) return []
  const messageId = typeof m.id === 'string' ? m.id : null
  const requestId = typeof record.requestId === 'string' ? record.requestId : null
  const uuid = typeof record.uuid === 'string' ? record.uuid : null
  const key =
    messageId !== null || requestId !== null
      ? `${messageId ?? ''}:${requestId ?? ''}`
      : uuid !== null
        ? `uuid:${uuid}`
        : null
  return [
    {
      key,
      timestampMs,
      model: model || 'unknown',
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
      entrypoint: state.entrypoint,
      tokens: channelsOf(u),
    },
  ]
}

// Match ASCII markers as raw bytes: UTF-8 cannot false-match them mid-sequence, and no line string is allocated.
const NEEDLES = [Buffer.from('"usage"'), Buffer.from('"entrypoint"')]
const mightCarryUsage = (line: Buffer) => NEEDLES.some((needle) => line.includes(needle))

async function guardMatches(handle: FileHandle, position: TranscriptPosition): Promise<boolean> {
  if (position.guardLength <= 0 || position.guardLength > GUARD_LENGTH) return false
  try {
    const window = Buffer.alloc(position.guardLength)
    const { bytesRead } = await handle.read(
      window,
      0,
      position.guardLength,
      position.resumeOffset - position.guardLength,
    )
    return bytesRead === position.guardLength && fnv1a(window) === position.guardHash
  } catch {
    return false
  }
}

/** One buffer is reused, so a chunk is only valid until the next one is requested. */
async function* readChunks(handle: FileHandle, start: number): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  for (let position = start; ; ) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) return
    position += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
}

const validState = (s: unknown): s is ReaderState =>
  typeof s === 'object' &&
  s !== null &&
  (typeof (s as ReaderState).entrypoint === 'string' || (s as ReaderState).entrypoint === null)

/** Returns null on a read failure: treating it as empty would hide usage until the file changes. */
export async function readTranscriptRecords(
  filePath: string,
  resumeFrom?: TranscriptPosition,
  options?: { readonly maxLineBytes?: number },
): Promise<TranscriptParseResult | null> {
  const maxLine = options?.maxLineBytes ?? MAX_LINE_BYTES
  let handle: FileHandle
  try {
    handle = await open(filePath, 'r')
  } catch {
    return null
  }
  try {
    const state: { entrypoint: string | null } = { entrypoint: null }
    let resumed = false
    let start = 0
    if (
      resumeFrom !== undefined &&
      resumeFrom.resumeOffset > 0 &&
      validState(resumeFrom.state) &&
      (await guardMatches(handle, resumeFrom))
    ) {
      state.entrypoint = resumeFrom.state.entrypoint
      start = resumeFrom.resumeOffset
      resumed = true
    }
    const toLine = (buf: Buffer): string =>
      (buf.length > 0 && buf[buf.length - 1] === CARRIAGE_RETURN ? buf.subarray(0, -1) : buf).toString('utf8')
    const records: UsageRecord[] = []
    let skippedLines = 0
    let resumeOffset = start
    let scanOffset = start
    let pending: Buffer[] = []
    let pendingBytes = 0
    let oversize = false
    const append = (segment: Buffer) => {
      pendingBytes += segment.length
      if (oversize || pendingBytes > maxLine) {
        oversize = true
        pending = []
        return
      }
      // Copy: the next read overwrites the chunk this segment points into.
      if (segment.length > 0) pending.push(Buffer.from(segment))
    }
    const finish = (lineState: { entrypoint: string | null }, out: UsageRecord[]) => {
      if (oversize) skippedLines += 1
      else if (pendingBytes > 0) {
        const line = pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes)
        if (mightCarryUsage(line)) out.push(...parseClaudeLine(toLine(line), lineState))
      }
      pending = []
      pendingBytes = 0
      oversize = false
    }
    for await (const chunk of readChunks(handle, start)) {
      let lineStart = 0
      while (lineStart < chunk.length) {
        const newlineIndex = chunk.indexOf(NEWLINE, lineStart)
        if (newlineIndex === -1) {
          append(chunk.subarray(lineStart))
          break
        }
        if (pendingBytes === 0 && !oversize) {
          const line = chunk.subarray(lineStart, newlineIndex)
          if (line.length > maxLine) skippedLines += 1
          else if (mightCarryUsage(line)) records.push(...parseClaudeLine(toLine(line), state))
        } else {
          append(chunk.subarray(lineStart, newlineIndex))
          finish(state, records)
        }
        lineStart = newlineIndex + 1
        resumeOffset = scanOffset + lineStart
      }
      scanOffset += chunk.length
    }
    // An unfinished tail is parsed against a copy of the state; the next scan rereads it from resumeOffset.
    const committed: ReaderState = { entrypoint: state.entrypoint }
    finish({ entrypoint: state.entrypoint }, records)
    const guardLength = Math.min(GUARD_LENGTH, resumeOffset)
    let guardHash = 0
    if (guardLength > 0) {
      const window = Buffer.alloc(guardLength)
      await handle.read(window, 0, guardLength, resumeOffset - guardLength)
      guardHash = fnv1a(window)
    }
    return { records, skippedLines, position: { resumeOffset, guardLength, guardHash, state: committed }, resumed }
  } catch {
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}
