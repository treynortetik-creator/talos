// Search UI logic that needs no React (docs/V2-FEATURES.md V3.3).
import {
  foldForSearch,
  type MessageT,
  parseQueryTerms,
  type SearchFiltersT,
  type SearchHitT,
} from '@talos-app/protocol'

export const MIN_CHARS = 2
export const DEBOUNCE_MS = 300
export const RECENT_KEY = 'talos.search.recent'
export const RECENT_MAX = 10

export type Seg = { text: string; mark: boolean }

/**
 * The snippet cut at `marks` ([start,end) UTF-16 offsets into the plain snippet), as text segments. React renders each as a
 * text node, so a snippet that contains `<img onerror=…>` is shown as that text, never parsed. Bad offsets are clamped.
 */
export function segments(snippet: string, marks: ReadonlyArray<readonly [number, number]>): Seg[] {
  const out: Seg[] = []
  let at = 0
  const sorted = [...marks].sort((a, b) => a[0] - b[0])
  for (const [rawS, rawE] of sorted) {
    const s = Math.max(at, Math.min(snippet.length, rawS))
    const e = Math.max(s, Math.min(snippet.length, rawE))
    if (e === s) continue
    if (s > at) out.push({ text: snippet.slice(at, s), mark: false })
    out.push({ text: snippet.slice(s, e), mark: true })
    at = e
  }
  if (at < snippet.length) out.push({ text: snippet.slice(at), mark: false })
  return out
}

export type TimeRange = 'any' | 'day' | 'week' | 'month'
export const RANGE_LABEL: Record<TimeRange, string> = {
  any: 'Any time',
  day: 'Past 24 hours',
  week: 'Past week',
  month: 'Past month',
}
const RANGE_MS: Record<Exclude<TimeRange, 'any'>, number> = {
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
}

export function filtersFor(
  s: { threadId: string; from: SearchFiltersT['from']; hasFile: boolean; range: TimeRange },
  nowMs: number,
): SearchFiltersT {
  return {
    thread_ids: s.threadId ? [s.threadId] : [],
    from: s.from,
    has_file: s.hasFile ? true : null,
    after: s.range === 'any' ? null : new Date(nowMs - RANGE_MS[s.range]).toISOString(),
    before: null,
  }
}

/** Words only, as the Mac's tokenizer sees them: every run of punctuation and whitespace (a line break, a tab) becomes one space. */
const squash = (s: string): string => s.replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
const isWordChar = (c: string): boolean => /[\p{L}\p{N}\p{M}]/u.test(c)

/**
 * The offline fallback (V3.2): a folded substring search over messages cached on this device. Every word must appear;
 * the newest match first. Marks are computed on the folded text, which has the same length for the Latin text this
 * handles, and are dropped when folding changed the length.
 */
export function searchCached(
  messages: Record<string, MessageT[]>,
  q: string,
  filters: SearchFiltersT,
  sort: 'relevance' | 'newest',
  limit = 50,
): SearchHitT[] {
  const parsed = parseQueryTerms(q).map((t) => ({ text: squash(foldForSearch(t.text)).trim(), neg: t.neg }))
  const terms = parsed.filter((t) => !t.neg && t.text).map((t) => t.text)
  const excluded = parsed.filter((t) => t.neg && t.text).map((t) => t.text)
  if (terms.length === 0) return [] // nothing positive to find (the bridge answers an all-negative query the same way)
  const after = filters.after ? Date.parse(filters.after) : null
  const rows: Array<{ m: MessageT; text: string; where: 'text' | 'transcript' | 'attachment_name' | 'card' }> = []
  for (const list of Object.values(messages)) {
    for (const m of list) {
      if (filters.thread_ids.length && !filters.thread_ids.includes(m.thread_id)) continue
      if (filters.from === 'owner' && (m.author !== 'owner' || m.via === 'share')) continue // shares are not owner words
      if (filters.from === 'agent' && m.author !== 'agent' && m.author !== 'system') continue
      if (after !== null && Date.parse(m.created_at) < after) continue
      if (filters.has_file && !m.attachments?.some((a) => a.role === 'attachment' && a.kind !== 'voice_note')) continue
      // the bridge's card column: card and hook rows' text (kept out of `text`), an app row's label and tool name
      const cardish = m.kind === 'event' || m.kind === 'card' || m.author === 'hook'
      const appText = m.kind === 'app' && m.app ? [m.app.label, m.app.tool].filter(Boolean).join('\n') : ''
      const candidates: Array<[string, 'text' | 'transcript' | 'attachment_name' | 'card']> = [
        [cardish ? '' : (m.text ?? ''), 'text'],
        // a shared page's title, text and link are searchable like the bridge's `share` column; not the owner's words under From: You
        [
          filters.from === 'owner' || !m.share_content
            ? ''
            : [m.share_content.title, m.share_content.text, m.share_content.url].filter(Boolean).join('\n'),
          'text',
        ],
        [m.transcript?.text ?? '', 'transcript'],
        [
          // a share's attached files are page material: not the owner's words under From: You (#1527; the bridge's share_names)
          filters.from === 'owner' && m.share_content
            ? ''
            : (m.attachments ?? [])
                .filter((a) => a.role !== 'voice_reply')
                .map((a) => a.name)
                .join('\n'),
          'attachment_name',
        ],
        [cardish ? (m.text ?? '') : appText, 'card'],
      ]
      const folded = candidates.map(([text]) => squash(foldForSearch(text)))
      // an excluded word anywhere in the message removes it, as the bridge's NOT does across every column. Whole words only,
      // as the Mac's NOT matches tokens: squashed, "-c++" is the word "c", which must not drop "cat" or "-.net" "network" (#1837)
      if (excluded.some((t) => folded.some((f) => ` ${f} `.includes(` ${t} `)))) continue
      let hit = candidates.findIndex(([text], i) => text && terms.every((t) => folded[i]?.includes(t)))
      // words may be split across fields (a caption and a filename): all must match collectively, then show a field with one
      if (hit < 0 && terms.every((t) => folded.some((f) => f.includes(t))))
        hit = folded.findIndex((f) => terms.some((t) => f.includes(t)))
      const picked = candidates[hit]
      if (picked) rows.push({ m, text: picked[0], where: picked[1] })
    }
  }
  rows.sort((a, b) => Date.parse(b.m.created_at) - Date.parse(a.m.created_at))
  void sort // offline there is no relevance score: newest first either way
  return rows.slice(0, limit).map(({ m, text, where }) => {
    // Fold per code point, remembering where each folded char came from, so a position found in the (shorter, accent-
    // stripped) folded text maps back to a UTF-16 offset in the original message.
    let folded = ''
    const origAt: number[] = []
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i) ?? 0
      const ch = String.fromCodePoint(cp)
      const f = foldForSearch(ch)
      for (const c of f) {
        if (!isWordChar(c)) {
          if (folded.endsWith(' ')) continue // a run of punctuation and whitespace is one space, as in `squash`
          origAt.push(i)
          folded += ' '
          continue
        }
        for (let k = 0; k < c.length; k++) origAt.push(i)
        folded += c
      }
      i += ch.length
    }
    origAt.push(text.length)
    const first = Math.max(0, Math.min(...terms.map((t) => folded.indexOf(t)).filter((i) => i >= 0)))
    const start = Math.max(0, (origAt[first] ?? 0) - 60)
    const snippet = `${start > 0 ? '…' : ''}${text.slice(start, start + 240).replace(/\s/g, ' ')}`
    const lead = start > 0 ? 1 : 0
    const marks: Array<[number, number]> = []
    for (const t of terms) {
      for (
        let at = folded.indexOf(t);
        at >= 0 && (origAt[at] ?? 0) < start + 240 && marks.length < 20;
        at = folded.indexOf(t, at + t.length)
      ) {
        const s0 = origAt[at] ?? 0
        const e0 = origAt[at + t.length] ?? text.length
        if (s0 >= start && e0 <= start + 240) marks.push([s0 - start + lead, e0 - start + lead])
      }
    }
    return {
      message_id: m.id,
      thread_id: m.thread_id,
      seq: m.seq ?? null,
      author: m.author,
      kind: m.kind,
      via: m.via ?? 'app',
      created_at: m.created_at,
      match_in: where,
      snippet: snippet.slice(0, 320),
      marks: marks.sort((a, b) => a[0] - b[0]),
      ...(m.heartbeat ? { heartbeat: true as const } : {}),
    }
  })
}

// ---- the last 10 queries per device (a per-viewer convenience: every access guarded) ------------------------------------

export function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

export function pushRecent(q: string): string[] {
  const t = q.trim()
  if (t.length < MIN_CHARS) return loadRecent()
  const next = [t, ...loadRecent().filter((x) => x !== t)].slice(0, RECENT_MAX)
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // private window or blocked storage: the list just doesn't persist
  }
  return next
}

export function clearRecent(): void {
  try {
    localStorage.removeItem(RECENT_KEY)
  } catch {
    // nothing stored
  }
}

/** Where words match (the same line on /search and in a thread's search). The Mac still indexes old voice notes' transcripts. */
export const SEARCH_WORDS = 'Words match anywhere in a message, an old voice note or a file name.'
