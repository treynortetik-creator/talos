// A terminal thread's `/context`: Claude Code writes the result into the session's transcript as a user entry that starts
// `## Context Usage`. The bridge notes the file's size before the command is typed and, once the pane has settled, reads only what was
// added since. The transcript is untrusted text: numbers come only from its tables, names are capped and lose control characters.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { contextText } from '@talos-app/protocol'
import { findTranscript, keepAskedWindow, safeClaudeDir } from '../router/worker-context.ts'
import type { SdkContextUsage } from '../sdk-thread/port.ts'
import { WorkersReader } from '../worker/files.ts'

const MAX_READ = 256 * 1024
const MAX_NAME = 60
const HEAD = '## Context Usage'

/** Where the thread's transcript ends now: undefined when its session or file is not known. */
export function transcriptMark(
  home: string,
  env: { userHome: string; claudeConfigDir?: string | undefined } | undefined,
  lead: string,
) {
  try {
    const dir = env && safeClaudeDir(env.userHome, env.claudeConfigDir)
    const entry = new WorkersReader(home).read()?.threads[lead]
    const id = entry?.session_id
    const path = dir && id ? findTranscript(dir, id) : undefined
    return path && id
      ? { path, size: statSync(path).size, keep: (w: number) => keepAskedWindow(home, lead, entry, w) }
      : undefined
  } catch {
    return undefined
  }
}

/** "114.8k", "1.2M", "850", "~480" as a count; undefined when it is none. */
export function countOf(s: string | undefined): number | undefined {
  const m = /^~?\s*(\d[\d,]*(?:\.\d+)?)\s*([kKmM]?)$/.exec((s ?? '').trim())
  if (!m) return undefined
  const n = Number((m[1] ?? '').replace(/,/g, '')) * ({ k: 1e3, m: 1e6 }[(m[2] ?? '').toLowerCase()] ?? 1)
  return Number.isFinite(n) ? Math.round(n) : undefined
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CTRL = /[\u0000-\u001f\u007f-\u009f]/g
const clean = (s: string) => s.replace(CTRL, ' ').trim().slice(0, MAX_NAME)
const cells = (line: string) =>
  line
    .split('|')
    .slice(1, -1)
    .map((c) => c.trim())

/** The usage a `## Context Usage` entry holds, or undefined when its total or its category table is not there. */
export function parseContextEntry(text: string): SdkContextUsage | undefined {
  const t = /\*\*Tokens:\*\*\s*([\d.,]+[kKmM]?)\s*\/\s*([\d.,]+[kKmM]?)/.exec(text)
  const totalTokens = countOf(t?.[1])
  const maxTokens = countOf(t?.[2])
  if (totalTokens === undefined || !maxTokens) return undefined
  const categories: NonNullable<SdkContextUsage['categories']> = []
  const memoryFiles: NonNullable<SdkContextUsage['memoryFiles']> = []
  let head: string[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) {
      head = []
      continue
    }
    const c = cells(line)
    if (head.length === 0) head = c.map((x) => x.toLowerCase())
    else if (!/^[-:\s]+$/.test(c.join(''))) {
      const tokens = countOf(c[head.indexOf('tokens')])
      // a path keeps its last two pieces, each capped: capping the whole would cut the file's own name off
      const name =
        head[0] === 'category'
          ? clean(c[0] ?? '')
          : (c[head.indexOf('path')] ?? '').split(/[\\/]/).filter(Boolean).slice(-2).map(clean).join('/')
      if (tokens === undefined || !name) continue
      if (head[0] === 'category') {
        const kind = / \(deferred\)$/i.test(name)
          ? 'deferred'
          : /^free space$/i.test(name)
            ? 'free'
            : /buffer/i.test(name)
              ? 'buffer'
              : 'used'
        categories.push({ name, tokens, kind })
      } else if (head.includes('path')) memoryFiles.push({ path: name, tokens })
    }
  }
  return categories.length ? { totalTokens, maxTokens, categories, memoryFiles } : undefined
}

/** The words for the newest `/context` entry written after `mark.size`, or undefined (nothing readable there). */
export function contextSince(mark: {
  path: string
  size: number
  keep?: (window: number) => void
}): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(mark.path, 'r')
    const end = fstatSync(fd).size
    const from = Math.max(mark.size, end - MAX_READ)
    if (end <= from) return undefined
    const buf = Buffer.alloc(end - from)
    readSync(fd, buf, 0, buf.length, from)
    const lines = buf.toString('utf8').split('\n')
    if (from > mark.size) lines.shift() // a cut line
    for (const l of lines.reverse()) {
      if (!l.includes(HEAD)) continue
      const m = (JSON.parse(l) as { type?: string; message?: { content?: unknown } }).message?.content
      const u = typeof m === 'string' && m.startsWith(HEAD) ? parseContextEntry(m) : undefined
      if (u) {
        try {
          mark.keep?.(u.maxTokens) // the window Claude itself named: the meter's from now on
        } catch {
          // the answer still goes out
        }
        return contextText(u)
      }
    }
  } catch {
    // a line being written, or a file that went away: today's answer stays
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return undefined
}
