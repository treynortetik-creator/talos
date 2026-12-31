// Ported from t3code apps/server/src/project/AgentSessionScanner.ts, commit 2edbcb370636b8c80866da3dc2711cce0ebdf100,
// MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md.
// What a saved Claude Code chat shows: the words the person typed and Claude's answers, nothing else (no tool calls, no hidden
// records, no files). Pure text in, rows out; every field is somebody else's data, so its type is checked before use.

import { WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { FIRST_LINES, firstRequestWords, MAIN_POINTER, MAIN_TIMER_LINE } from '../main-wake.ts'
import { oneLine } from '../owner-words.ts'

export type PastRow = { author: 'owner' | 'agent'; text: string; at: number | undefined }

/** The first thing the person typed and the latest rows, at most this many rows (T3's MAX_IMPORTED_MESSAGES). */
export const MAX_ROWS = 200

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : undefined

const trimBlankLines = (text: string) => text.replace(/^\s*\n/, '').trimEnd()

function extractText(content: unknown): string {
  if (typeof content === 'string') return trimBlankLines(content)
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((b) => {
      const o = obj(b)
      return o?.type === 'text' && typeof o.text === 'string' ? [trimBlankLines(o.text)] : []
    })
    .filter((text) => text.length > 0)
    .join('\n')
}

function isHidden(r: Obj): boolean {
  return (
    r.isSidechain === true || r.isMeta === true || r.isCompactSummary === true || obj(r.attachment)?.isMeta === true
  )
}

function leadingBlocksEnd(text: string, block: RegExp): number {
  let end = 0
  while (block.test(text)) end = block.lastIndex
  return end
}

/** Claude Code records its own screen output as things the person said; this is where the leading blocks of it end. */
const uiOutputEnd = (text: string) =>
  leadingBlocksEnd(
    text,
    /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*/y,
  )

function isShellOutput(text: string): boolean {
  if (text.startsWith('<bash-stderr>')) return text.endsWith('</bash-stderr>')
  if (!text.startsWith('<bash-stdout>')) return false
  return (
    text.endsWith('</bash-stdout>') || (text.endsWith('</bash-stderr>') && /<\/bash-stdout>\s*<bash-stderr>/.test(text))
  )
}

/** A slash command as it was typed, or null for any other text. */
function typedCommand(text: string): string | null {
  if (!/^<command-(?:name|message)>/.test(text)) return null
  if (leadingBlocksEnd(text, /<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*/y) !== text.length) return null
  const name =
    /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim() ||
    `/${/<command-message>([^<]*)<\/command-message>/.exec(text)?.[1]?.trim() ?? ''}`
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? ''
  return args.length === 0 ? name : `${name} ${args}`
}

/** What a user record shows the person typed; empty when Claude Code wrote it. */
function typedText(text: string): string {
  // Leading reminders and editor notes are added by the app around the person's words, never typed: dropped here (T3 keeps them).
  const said = text.replace(/^(?:\s*<(system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>)+\s*/, '')
  if (
    uiOutputEnd(said) === said.length ||
    said.startsWith(MAIN_TIMER_LINE) ||
    said.startsWith('<task-notification>') ||
    isShellOutput(said) ||
    /^\[Request interrupted by user(?: for tool use)?\]$/.test(said)
  )
    return ''
  const shellInput = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(said)?.[1]
  if (shellInput !== undefined) return `!${shellInput}`
  return typedCommand(said) ?? firstRequestWords(said) ?? said
}

/** One line of the saved file as a row, or null when it shows nothing (or is not a record at all). */
export function rowOf(line: string): PastRow | null {
  let r: Obj | undefined
  try {
    r = obj(JSON.parse(line))
  } catch {
    return null
  }
  if (!r || isHidden(r)) return null
  const attachment = obj(r.attachment)
  // a prompt sent while Claude was still working is saved as a queued command
  const queued = r.type === 'attachment' && attachment?.type === 'queued_command' && attachment.commandMode === 'prompt'
  if (r.type !== 'user' && r.type !== 'assistant' && !queued) return null
  const raw = extractText(queued ? attachment?.prompt : obj(r.message)?.content)
  const author = r.type === 'assistant' ? 'agent' : 'owner'
  const text = author === 'owner' ? typedText(raw) : raw
  if (!text.trim()) return null
  const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : Number.NaN
  return { author, text, at: Number.isFinite(at) ? at : undefined }
}

const POINTERS = new Set([WORKER_POINTER_TEXT, MAIN_POINTER])
const fromTalos = (text: string) =>
  /^\s*<channel source="talos-app"/.test(text) ||
  POINTERS.has(text.trim()) ||
  text.startsWith(MAIN_TIMER_LINE) ||
  FIRST_LINES.some((l) => text.startsWith(l))

/**
 * Whether one line shows the chat to be a session of Talos's own: the agent used Talos's tools in it, or Talos handed it a message.
 * Looks at the record's own fields: a chat that only talks about these words is the owner's.
 */
export function isTalosRecord(line: string): boolean {
  if (!line.includes('talos-app') && !line.includes('Talos: new message')) return false
  let r: Obj | undefined
  try {
    r = obj(JSON.parse(line))
  } catch {
    return false
  }
  if (!r) return false
  const content = obj(r.message)?.content
  if (r.type === 'assistant')
    return (
      Array.isArray(content) &&
      content.some((b) => {
        const o = obj(b)
        return o?.type === 'tool_use' && typeof o.name === 'string' && o.name.startsWith('mcp__talos-app__')
      })
    )
  if (r.type === 'user') return fromTalos(extractText(content))
  if (r.type === 'attachment') return fromTalos(extractText(obj(r.attachment)?.prompt))
  return r.type === 'queue-operation' && fromTalos(extractText(r.content))
}

const MAX_TITLE = 80
/** In the order they win: the name the owner gave, the name Claude Code made, its older summary. */
const TITLE_RECORDS = [
  ['custom-title', 'customTitle'],
  ['ai-title', 'aiTitle'],
  ['summary', 'summary'],
] as const

/** A title as the list shows it. What cannot be seen (zero-width, direction overrides, half a character) goes first. */
const cleanTitle = (text: string) => oneLine(text.replace(/[\p{Cf}\p{Cs}]/gu, ''), MAX_TITLE) || undefined

/** A slash command with nothing after it says nothing about the chat. */
const BARE_COMMAND = /^\/[\w:.-]+$/

/** What a chat is about, from whole lines of its start and of its end (`end` is empty when `start` is the whole file). */
export function titleOf(start: readonly string[], end: readonly string[]): string | undefined {
  const named = new Map<string, string>()
  for (const line of [...start, ...end]) {
    if (!line.includes('title') && !line.includes('summary')) continue
    let r: Obj | undefined
    try {
      r = obj(JSON.parse(line))
    } catch {
      continue
    }
    for (const [type, field] of TITLE_RECORDS) {
      const value = r?.type === type ? r[field] : undefined
      const title = typeof value === 'string' ? cleanTitle(value) : undefined
      if (title) named.set(type, title) // the newest wins
    }
  }
  for (const [type] of TITLE_RECORDS) {
    const title = named.get(type)
    if (title) return title
  }
  // the first typed message is at the start or it is not known: a later one is never taken for it
  for (const line of start) {
    const row = rowOf(line)
    if (row?.author !== 'owner' || BARE_COMMAND.test(row.text.trim())) continue
    const title = cleanTitle(row.text)
    if (title) return title
  }
  return undefined
}

/** Holds the first typed row and the latest rows, and counts the ones it let go. */
export function historyWindow() {
  const recent: PastRow[] = []
  let first: PastRow | undefined
  let dropped = 0
  return {
    push(row: PastRow) {
      if (!first && row.author === 'owner') first = row
      recent.push(row)
      // one place is kept for the first typed row once it has left the latest ones
      if (recent.length > MAX_ROWS - 1 && recent.shift() !== first) dropped++
    },
    rows: () => (first && !recent.includes(first) ? [first, ...recent] : [...recent]),
    dropped: () => dropped,
  }
}
