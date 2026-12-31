// The agent's reply as it is being written (#1720), supervisor side: Main's session, and each thread that has its own SDK session. The owner reads what goes through the `reply` tool, so the live text is
// that tool call's `text` input, which the SDK streams as pieces of JSON (`input_json_delta`) before the tool runs.
//   - `readReplyInput` reads those pieces so far: the thread, the text up to the last whole character, and whether the reply is quiet.
//   - `LiveReply` takes the root stream events of one session and keeps its file (0600, written whole) at most every
//     LIVE_REPLY_EVERY_MS: `<home>/threads/main.reply-live.json`, or `<thread id>.thread-reply-live.json`. The bridge watches the folder
//     (session/live-reply-feed.ts). The file is removed when the turn ends, when the reply is ended, and at start, so no old text is ever
//     read as new. `ThreadLiveReplies` keeps one `LiveReply` per thread.
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ThreadId } from '@talos-app/protocol'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { readSmallFile } from '../small-file.ts'
import type { NextMessage } from './next-message.ts'
import type { SdkMessage } from './port.ts'

/** The tool whose input is the owner's message. */
export const REPLY_TOOL = 'mcp__talos-app__reply'
export const LIVE_REPLY_EVERY_MS = 150
/** The most text the file carries; the bridge stops its own updates at 32,000 characters. */
const TEXT_MAX = 40_000
/** What the bridge reads of the file (40,000 characters at up to 4 bytes each, and the rest of the line). */
const FILE_MAX_BYTES = 256 * 1024

/** `pid`: the supervisor that wrote it. Once that process is gone nothing will remove the file, so the bridge stops showing it. */
export type LiveReplyFile = {
  key: string
  thread: string
  text: string
  started_at: number
  done: boolean
  pid?: number
  suggestion?: string
}

const MAIN_FILE = 'main.reply-live.json'
const THREAD_FILE = '.thread-reply-live.json'

/** `owner`: the thread whose session writes the file, or '' for Main. A thread is checked to be a thread id before it gets here. */
export const liveReplyPath = (home: string, owner = ''): string =>
  join(home, 'threads', owner ? `${owner}${THREAD_FILE}` : MAIN_FILE)

/** Whose live file `name` is ('' Main's, else a thread id), or null: not a live file. */
export function liveReplyOwner(name: string): string | null {
  if (name === MAIN_FILE) return ''
  const id = name.endsWith(THREAD_FILE) ? name.slice(0, -THREAD_FILE.length) : ''
  return ThreadId.safeParse(id).success ? id : null
}

/** The threads that have a live file now. */
export function threadLiveReplyOwners(home: string): string[] {
  try {
    return readdirSync(join(home, 'threads')).flatMap((n) => liveReplyOwner(n) || [])
  } catch {
    return []
  }
}

/** Bridge side: the file as the supervisor left it, or nothing (absent, a link, too big, not the shape). */
export function readLiveReply(home: string, owner = ''): LiveReplyFile | undefined {
  const file = readSmallFile(liveReplyPath(home, owner), FILE_MAX_BYTES)
  if (file.kind !== 'data') return undefined
  try {
    const v = JSON.parse(file.text) as Partial<LiveReplyFile>
    if (typeof v.key !== 'string' || typeof v.thread !== 'string' || typeof v.text !== 'string') return undefined
    if (typeof v.started_at !== 'number' || typeof v.done !== 'boolean') return undefined
    const pid = Number.isInteger(v.pid) && (v.pid as number) > 0 ? { pid: v.pid } : {}
    return {
      key: v.key,
      thread: v.thread,
      text: v.text,
      started_at: v.started_at,
      done: v.done,
      ...pid,
      ...(typeof v.suggestion === 'string' ? { suggestion: v.suggestion } : {}),
    }
  } catch {
    return undefined
  }
}

export type ReplyInput = {
  thread?: string
  text?: string
  /** `silent: true` or `format: plain` was seen (false once either is seen to be off): such a reply follows the final message's rules and shows nothing. */
  hidden?: boolean
}

type Str = { value: string; complete: boolean; end: number }
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const SIMPLE: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }

/**
 * A JSON string that starts at `from` (the opening quote): its value so far. An escape that is not all there yet is left out, and so is a
 * high surrogate whose partner has not arrived, so the text never ends in half a character.
 */
function readString(s: string, from: number): Str {
  let out = ''
  let i = from + 1
  while (i < s.length) {
    const ch = s[i] as string
    if (ch === '"') return { value: out, complete: true, end: i + 1 }
    if (ch !== '\\') {
      out += ch
      i++
      continue
    }
    const next = s[i + 1]
    if (next === undefined) break
    if (next !== 'u') {
      out += SIMPLE[next] ?? next
      i += 2
      continue
    }
    const hex = s.slice(i + 2, i + 6)
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) break
    const unit = Number.parseInt(hex, 16)
    if (isHigh(unit)) {
      // its low half follows as another \uXXXX; until all of it is there, show nothing of the pair
      const rest = s.slice(i + 6, i + 12)
      if (rest.length < 6 && '\\u'.startsWith(rest.slice(0, 2)) && /^(\\(u[0-9a-fA-F]{0,4})?)?$/.test(rest)) break
      if (/^\\u[dD][c-fC-F][0-9a-fA-F]{2}$/.test(rest)) {
        out += String.fromCharCode(unit, Number.parseInt(rest.slice(2), 16))
        i += 12
        continue
      }
    }
    out += String.fromCharCode(unit)
    i += 6
  }
  // cut in the middle: a high surrogate typed raw (not as an escape) at the very end waits for its partner too
  if (out.length > 0 && isHigh(out.charCodeAt(out.length - 1))) out = out.slice(0, -1)
  return { value: out, complete: false, end: s.length }
}

/** The end of a nested value (an object or list) that starts at `from`, or -1 while it is not all there. */
function skipNested(s: string, from: number): number {
  let depth = 0
  for (let i = from; i < s.length; i++) {
    const ch = s[i]
    if (ch === '"') {
      const str = readString(s, i)
      if (!str.complete) return -1
      i = str.end - 1
    } else if (ch === '{' || ch === '[') depth++
    else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1
  }
  return -1
}

/**
 * The reply tool's input as far as it has arrived: `thread_id` (or its alias `chat_id`), `text`, and whether the reply is silent or plain.
 * Keys may come in any order; only the top level is read, so a key inside another value counts for nothing; what is not there yet is absent.
 */
export function readReplyInput(partial: string): ReplyInput {
  const got: { thread_id?: string; chat_id?: string; text?: string; silent?: boolean; format?: string } = {}
  let i = partial.indexOf('{')
  if (i < 0) return {}
  i++
  const skip = () => {
    while (i < partial.length && /[\s,]/.test(partial[i] as string)) i++
  }
  for (;;) {
    skip()
    if (partial[i] !== '"') break
    const key = readString(partial, i)
    if (!key.complete) break
    i = key.end
    while (i < partial.length && /\s/.test(partial[i] as string)) i++
    if (partial[i] !== ':') break
    i++
    while (i < partial.length && /\s/.test(partial[i] as string)) i++
    const c = partial[i]
    if (c === '"') {
      const v = readString(partial, i)
      // a thread id is the thread only once its string is whole; the text and the format are read as far as they go
      if (
        key.value === 'text' ||
        ((key.value === 'thread_id' || key.value === 'chat_id' || key.value === 'format') && v.complete)
      )
        got[key.value] = v.value
      if (!v.complete) break
      i = v.end
    } else if (c === '{' || c === '[') {
      const end = skipNested(partial, i)
      if (end < 0) break
      i = end
    } else if (c !== undefined) {
      const m = /^[^,}\]\s]*/.exec(partial.slice(i))
      const word = m?.[0] ?? ''
      if (i + word.length >= partial.length) {
        // a word at the very end may be half of a longer one; `true` and `false` are whole as soon as they are all there
        if (key.value === 'silent' && (word === 'true' || word === 'false')) got.silent = word === 'true'
        break
      }
      if (key.value === 'silent') got.silent = word === 'true'
      i += word.length
    } else break
  }
  const thread = got.thread_id || got.chat_id
  const hidden =
    got.silent === undefined && got.format === undefined ? undefined : got.silent === true || got.format === 'plain'
  return {
    ...(thread ? { thread } : {}),
    ...(got.text !== undefined ? { text: got.text } : {}),
    ...(hidden === undefined ? {} : { hidden }),
  }
}

type Block = { id: string; buf: string; startedAt: number; done: boolean }
type Deps = {
  home: string
  /** The thread whose session this is; absent for Main. */
  owner?: string
  changed?: (owner: string) => void
  now?: () => number
  /** Runs `fn` after `ms`; returns what stops it. The default is a timer that does not keep the process alive. */
  later?: (fn: () => void, ms: number) => () => void
  /** Told once when the file cannot be written (the live text is a nicety: the real message still goes out). */
  audit?: (event: string, fields?: Record<string, string>) => void
}

const timer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms)
  t.unref?.()
  return () => clearTimeout(t)
}

export class LiveReply {
  private blocks = new Map<number, Block>()
  /** The reply the file shows: the one that began last. */
  private current: Block | undefined
  /** The calls of the message, by their place in it, and the first of them that was put to the owner. */
  private calls = new Map<string, number>()
  private askedAt = Number.POSITIVE_INFINITY
  private lastWrite = Number.NEGATIVE_INFINITY
  private cancel: (() => void) | undefined
  private written = false
  private complained = false
  private faulted = false

  private readonly path: string

  constructor(private readonly d: Deps) {
    this.path = liveReplyPath(d.home, d.owner)
    removeFile(this.path) // a file left by a child that died is never read as new
  }

  private now = () => (this.d.now ?? Date.now)()

  /**
   * The live text ends at the result. A later suggestion uses the same file briefly, keyed by the sent reply. A fault here
   * is reported once and never reaches the message loop.
   */
  onMessage(msg: SdkMessage, next?: NextMessage): void {
    try {
      this.read(msg)
      const suggestion = next?.read(msg)
      if (suggestion) {
        writeJsonAtomic(this.path, { ...suggestion, text: '', done: true, pid: process.pid, started_at: this.now() })
        this.written = true
        this.cancel = (this.d.later ?? timer)(() => this.end(), 5000)
      }
    } catch (e) {
      if (!this.faulted) this.d.audit?.('live_reply_fault', { error: (e as Error).message })
      this.faulted = true
    }
  }

  private read(msg: SdkMessage): void {
    if (msg.type === 'result') {
      this.end()
      return
    }
    if (msg.type !== 'stream_event' || (msg.parent_tool_use_id ?? null) !== null) return
    const ev = msg.event as
      | { type?: string; index?: number; content_block?: Record<string, unknown>; delta?: Record<string, unknown> }
      | undefined
    if (!ev || typeof ev.type !== 'string') return
    if (ev.type === 'message_start') {
      this.end() // a new message: the earlier one's tools have run
      return
    }
    const index = typeof ev.index === 'number' ? ev.index : -1
    if (ev.type === 'content_block_start') {
      const b = ev.content_block
      if (b?.type !== 'tool_use' || typeof b.id !== 'string') return
      this.calls.set(b.id, index)
      if (b.name !== REPLY_TOOL) return
      const block = { id: b.id, buf: '', startedAt: this.now(), done: false }
      this.blocks.set(index, block)
      this.current = block
    } else if (ev.type === 'content_block_delta') {
      const block = this.blocks.get(index)
      const piece = ev.delta?.type === 'input_json_delta' ? ev.delta.partial_json : undefined
      if (block && typeof piece === 'string') {
        block.buf += piece
        this.schedule()
      }
    } else if (ev.type === 'content_block_stop') {
      const block = this.blocks.get(index)
      if (!block) return
      block.done = true
      if (block === this.current) this.flush() // the whole text is there: written at once, not at the next beat
    }
  }

  /**
   * The call `id` is put to the owner: a reply behind it in the same message was worded as if the answer were a yes, so it is not shown
   * as it is written, also not after the answer. It comes as a message, or not at all (reply-hold.ts).
   */
  asked(id: string): void {
    this.askedAt = Math.min(this.askedAt, this.calls.get(id) ?? Number.POSITIVE_INFINITY)
    this.flush()
  }

  /** The turn is over, interrupted, or the child is gone: nothing more is shown and the file goes. */
  end(): void {
    this.cancel?.()
    this.cancel = undefined
    this.blocks.clear()
    this.calls.clear()
    this.askedAt = Number.POSITIVE_INFINITY
    this.current = undefined
    this.lastWrite = Number.NEGATIVE_INFINITY // the next reply's first words never wait for the previous turn
    this.unwrite()
  }

  private unwrite(): void {
    if (!this.written) return
    removeFile(this.path)
    this.written = false
    this.d.changed?.(this.d.owner ?? '')
  }

  private schedule(): void {
    if (this.cancel) return
    const wait = Math.max(0, this.lastWrite + LIVE_REPLY_EVERY_MS - this.now())
    if (wait === 0) {
      this.flush()
      return
    }
    this.cancel = (this.d.later ?? timer)(() => {
      this.cancel = undefined
      this.flush()
    }, wait)
  }

  private flush(): void {
    this.cancel?.()
    this.cancel = undefined
    const b = this.current
    if (!b) return
    if ((this.calls.get(b.id) ?? -1) > this.askedAt) {
      this.unwrite()
      return
    }
    const got = readReplyInput(b.buf)
    // a second reply that has no thread or text yet leaves the finished first one standing until its own real message comes
    if (got.hidden !== true && (!got.thread || got.text === undefined)) return
    if (!got.thread || got.text === undefined || got.hidden === true) {
      this.unwrite()
      return
    }
    if (got.text === '') return
    this.lastWrite = this.now()
    const file: LiveReplyFile = {
      key: b.id,
      thread: got.thread,
      text: got.text.slice(0, TEXT_MAX),
      started_at: b.startedAt,
      done: b.done,
      pid: process.pid,
    }
    try {
      if (!existsSync(join(this.d.home, 'threads')))
        mkdirSync(join(this.d.home, 'threads'), { recursive: true, mode: 0o700 })
      writeJsonAtomic(this.path, file)
      this.written = true
      this.d.changed?.(this.d.owner ?? '')
    } catch (e) {
      if (!this.complained) this.d.audit?.('live_reply_write_failed', { error: (e as Error).message })
      this.complained = true
    }
  }
}

/** The SDK threads' live replies: one writer and one file per thread, each on its own beat, so threads that write at once never mix. */
export class ThreadLiveReplies {
  private readonly of = new Map<string, LiveReply>()

  /** A supervisor that starts clears what one that died left, for threads whose session may not start again for a long time. */
  constructor(private readonly d: Omit<Deps, 'owner'>) {
    for (const t of threadLiveReplyOwners(d.home)) removeFile(liveReplyPath(d.home, t))
  }

  onMessage(thread: string, msg: SdkMessage, next?: NextMessage): void {
    let live = this.of.get(thread)
    if (!live) {
      if (!ThreadId.safeParse(thread).success) return // never a file name made of anything else
      live = new LiveReply({ ...this.d, owner: thread })
      this.of.set(thread, live)
    }
    live.onMessage(msg, next)
  }

  asked(thread: string, id: string): void {
    this.of.get(thread)?.asked(id)
  }

  /** The thread's session is gone (Stop, crash, park, archive, restart): so is its file. */
  end(thread: string): void {
    this.of.get(thread)?.end()
    this.of.delete(thread)
  }

  stop(): void {
    for (const t of [...this.of.keys()]) this.end(t)
  }
}
