// `@` and a thread's name in the owner's message is a link to that thread. The words themselves are the link: the app draws
// it and the Mac acts on it from the same signed text, by this one reading of it, so no frame or stored row has a field for it.
import { leadThreadFor } from './sub-threads.ts'
import { canBeDedicated } from './thread-sessions.ts'

export type ThreadMention = { id: string; start: number; end: number }

type Named = { id: string; name: string }

/** The parts of `text` that are code (a fenced block, an unclosed one too, or a code span): quoted output, not the owner's words. */
function codeRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  let open: { mark: string; at: number } | undefined
  let plainFrom = 0
  const spans = (from: number, to: number) => {
    for (const m of text.slice(from, to).matchAll(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g))
      out.push([from + m.index, from + m.index + m[0].length])
  }
  for (let at = 0; at <= text.length; ) {
    const nl = text.indexOf('\n', at)
    const end = nl === -1 ? text.length : nl
    const line = text.slice(at, end)
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1]
      if (close && close[0] === open.mark[0] && close.length >= open.mark.length) {
        out.push([open.at, end])
        open = undefined
        plainFrom = end
      }
    } else {
      const mark = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1]
      if (mark) {
        spans(plainFrom, at)
        open = { mark, at }
      }
    }
    at = end + 1
  }
  if (open) out.push([open.at, text.length])
  else spans(plainFrom, text.length)
  return out
}

const WORD = /[\p{L}\p{M}\p{N}_]/u
/** Whether an `@` at `at` can start a link: not inside a word, an address or a path. */
const startsMention = (text: string, at: number) =>
  at === 0 || !(WORD.test(text[at - 1] as string) || /[.@/\\+-]/.test(text[at - 1] as string))
/**
 * What may follow a name: the end, or anything that does not carry the word on (`@Home.md`, `@Home/x` and `@Home-2` are not Home).
 * A short ending (`@Home's`, `@Home'll`) is no part of the name; what follows it is held to the same rule.
 */
const endsName = (rest: string) =>
  !/^(?:[\p{L}\p{M}\p{N}_/\\]|[-.@:'\u2019][\p{L}\p{N}_])/u.test(
    rest.replace(/^['\u2019](?:s|ll|d|re|ve)(?=$|[^\p{L}\p{M}\p{N}_])/iu, ''),
  )

/**
 * The threads `text` names with `@`, in order. The name must be written exactly as it is, and the longest one wins. A name two
 * of these threads share names neither.
 */
export function threadMentions(text: string, threads: readonly Named[]): ThreadMention[] {
  if (!text.includes('@')) return []
  const byName = new Map<string, string | null>()
  for (const t of threads) {
    const name = t.name.trim()
    if (name) byName.set(name, byName.has(name) ? null : t.id)
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length)
  const code = codeRanges(text)
  const out: ThreadMention[] = []
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    if (!startsMention(text, at)) continue
    if (code.some(([from, to]) => at >= from && at < to)) continue
    const name = names.find(
      (n) => text.startsWith(n, at + 1) && endsName(text.slice(at + 1 + n.length, at + 8 + n.length)),
    )
    const id = name === undefined ? undefined : byName.get(name)
    if (name === undefined || !id) continue
    out.push({ id, start: at, end: at + 1 + name.length })
    at += name.length
  }
  return out
}

/**
 * `text` with no `@` that could start a link: a space goes after each one. For words someone else wrote (an event's title, a job's
 * name) that the app puts in the owner's box, where Send would make them the owner's own.
 */
export function withoutMentions(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    const splits = c === '@' && startsMention(out, out.length) && /^\S/.test(text.slice(i + 1, i + 2))
    out += splits ? '@ ' : c
  }
  return out
}

/**
 * The threads the owner may link from `threadId`: every other live one. Where a thread's own session answers, main's front
 * doors (the default thread, the inbox, system threads) are left out: they are never such a session's to read.
 */
export function linkableThreads<T extends Named & { kind: string; archived?: boolean; parent_id?: string | undefined }>(
  config: { threads: readonly T[]; default_thread: string; dedicated?: unknown },
  threadId: string,
): T[] {
  const lead = leadThreadFor(config, threadId)
  return config.threads.filter(
    (t) => t.id !== threadId && !t.archived && (lead === undefined || canBeDedicated(config, t.id)),
  )
}
