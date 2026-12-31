// Search UI logic that needs no React.
import {
  foldForSearch,
  hasWord,
  literalRuns,
  type MessageT,
  parseQueryTerms,
  type QueryTerm,
  runPattern,
  type SearchFiltersT,
  type SearchHitT,
} from '@talos-app/protocol'
import { foldQueryWords, foldWords } from '../../lib/paletteSearch.ts'

export const MIN_CHARS = 2
export const RECENT_KEY = 'talos.search.recent'
export const RECENT_MAX = 5

export function hitAuthor(hit: Pick<SearchHitT, 'heartbeat' | 'via' | 'author'>, agent: string): string {
  if (hit.heartbeat) return 'Heartbeat'
  if (hit.via === 'share') return 'Shared'
  if (hit.author === 'owner') return 'You'
  if (hit.author === 'agent') return agent
  if (hit.author === 'hook') return 'Integration'
  if (hit.author === 'app') return 'App'
  return 'System'
}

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

/**
 * An agent's words without their Markdown signs (`**bold**`, `` `code` ``, a leading `#`), as the chat shows them, with
 * the marks moved along. What the owner typed is plain text and stays as it is.
 */
export function plainHit(h: Pick<SearchHitT, 'author' | 'snippet' | 'marks'>): {
  snippet: string
  marks: Array<[number, number]>
} {
  const marks = h.marks.map(([s, e]): [number, number] => [s, e])
  if (h.author !== 'agent') return { snippet: h.snippet, marks }
  // where each kept piece of the old text starts, and how much was dropped before it
  const drop: Array<[number, number]> = []
  for (const m of h.snippet.matchAll(/^…?#{1,6} |\*\*|`([^`]+)`/g)) {
    const at = m.index
    if (m[1] !== undefined) drop.push([at, at + 1], [at + m[0].length - 1, at + m[0].length])
    else if (m[0].startsWith('…')) drop.push([at + 1, at + m[0].length])
    else drop.push([at, at + m[0].length])
  }
  const moved = (i: number) => i - drop.reduce((n, [s, e]) => n + Math.max(0, Math.min(i, e) - s), 0)
  let snippet = ''
  let at = 0
  for (const [s, e] of drop) {
    snippet += h.snippet.slice(at, s)
    at = e
  }
  return { snippet: snippet + h.snippet.slice(at), marks: marks.map(([s, e]) => [moved(s), moved(e)]) }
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

/** A word is looked for in the folded text. A term with no letter or digit is its emoji, looked for in the text as written. */
type Wanted = { word: string; emoji: string[] }
const wantedOf = (t: QueryTerm): Wanted =>
  hasWord(t.text)
    ? { word: squash(foldForSearch(t.text)).trim(), emoji: [] }
    : { word: '', emoji: literalRuns(t) ?? [] }
const has = (w: Wanted, folded: string, raw: string): boolean =>
  w.word ? folded.includes(w.word) : w.emoji.every((e) => raw.includes(e))

/** A message's folded fields, kept while the message is: folding is the slow part, and every letter typed searches again. */
type Folds = WeakMap<MessageT, string[]>
const allFolds: Folds = new WeakMap()
const ownerFolds: Folds = new WeakMap() // From: You leaves out what a share holds

export type CachedPage = { hits: SearchHitT[]; total: number; next: (() => CachedPage) | null }

/** All matches in one list. */
export function searchCached(messages: Record<string, MessageT[]>, q: string, filters: SearchFiltersT): SearchHitT[] {
  return cachedPage(messages, q, filters, Infinity).hits
}

/** Count every match, newest first. While typing, only build snippets for the page we can show. */
export function cachedPage(
  messages: Record<string, MessageT[]>,
  q: string,
  filters: SearchFiltersT,
  limit: number,
): CachedPage {
  const parsed = parseQueryTerms(q)
    .map((t) => ({ ...wantedOf(t), neg: t.neg }))
    .filter((t) => t.word || t.emoji.length)
  const terms = parsed.filter((t) => !t.neg)
  const excluded = parsed.filter((t) => t.neg)
  if (terms.length === 0) return { hits: [], total: 0, next: null }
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
      const folds = filters.from === 'owner' ? ownerFolds : allFolds
      const folded = folds.get(m) ?? candidates.map(([text]) => squash(foldForSearch(text)))
      folds.set(m, folded)
      // an excluded word anywhere in the message removes it, as the bridge's NOT does across every column. Whole words only,
      // as the Mac's NOT matches tokens: squashed, "-c++" is the word "c", which must not drop "cat" or "-.net" "network" (#1837)
      const isIn = (t: Wanted, i: number) => has(t, folded[i] ?? '', candidates[i]?.[0] ?? '')
      if (excluded.some((t) => folded.some((f, i) => (t.word ? ` ${f} `.includes(` ${t.word} `) : isIn(t, i)))))
        continue
      let hit = candidates.findIndex(([text], i) => text && terms.every((t) => isIn(t, i)))
      // words may be split across fields (a caption and a filename): all must match collectively, then show a field with one
      if (hit < 0 && terms.every((t) => folded.some((_, i) => isIn(t, i))))
        hit = folded.findIndex((_, i) => terms.some((t) => isIn(t, i)))
      const picked = candidates[hit]
      if (picked) rows.push({ m, text: picked[0], where: picked[1] })
    }
  }
  rows.sort((a, b) => Date.parse(b.m.created_at) - Date.parse(a.m.created_at))
  const hitFor = ({ m, text, where }: (typeof rows)[number]): SearchHitT => {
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
    // every match, as [start, end) in the original text
    const found: Array<[number, number]> = []
    for (const { word, emoji } of terms) {
      if (word)
        for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + word.length))
          found.push([origAt[at] ?? 0, origAt[at + word.length] ?? text.length])
      for (const e of emoji) for (const x of text.matchAll(runPattern(e))) found.push([x.index, x.index + x[0].length])
    }
    // Use the Mac's 300-character window and word break so long previews keep their height.
    const first = found.reduce((min, [at]) => Math.min(min, at), found[0]?.[0] ?? 0)
    let start = Math.max(0, first - 60)
    const space = text.slice(start, first).search(/\s/)
    if (start && space >= 0) start += space + 1
    const end = start + 300
    const snippet = text.slice(start, end).replace(/\s/g, ' ')
    const lead = start > 0 ? 1 : 0
    const marks = found
      .filter(([s0, e0]) => s0 >= start && e0 <= end)
      .slice(0, 20)
      .map(([s0, e0]): [number, number] => [s0 - start + lead, e0 - start + lead])
    return {
      message_id: m.id,
      thread_id: m.thread_id,
      seq: m.seq ?? null,
      author: m.author,
      kind: m.kind,
      via: m.via ?? 'app',
      created_at: m.created_at,
      match_in: where,
      snippet: `${lead ? '…' : ''}${snippet}${text.slice(end).trim() ? '…' : ''}`,
      marks: marks.sort((a, b) => a[0] - b[0]),
      ...(m.heartbeat ? { heartbeat: true as const } : {}),
    }
  }
  const page = (previous: SearchHitT[]): CachedPage => {
    const hits = previous.concat(rows.slice(previous.length, previous.length + limit).map(hitFor))
    return { hits, total: rows.length, next: hits.length < rows.length ? () => page(hits) : null }
  }
  return page([])
}

/**
 * The Mac's best `first` rows come first, and those already on screen keep their place among them; the rest follow in the
 * Mac's order. So nothing jumps without need, and a better match is never left below the rows a person sees.
 */
export function rankedHits(shown: SearchHitT[], ranked: SearchHitT[], first = 10): SearchHitT[] {
  if (!shown.length) return ranked
  const byId = new Map(ranked.slice(0, first).map((h) => [h.message_id, h]))
  const slots = shown.slice(0, first).map(({ message_id }) => {
    const match = byId.get(message_id)
    byId.delete(message_id)
    return match
  })
  const added = [...byId.values()]
  let i = 0
  const hits = slots.flatMap((match) => match ?? added[i++] ?? [])
  return hits.concat(added.slice(i), ranked.slice(first))
}

// ---- the last five queries per device (a per-viewer convenience: every access guarded) ------------------------------------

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
    window.dispatchEvent(new Event(RECENT_KEY))
  } catch {
    // private window or blocked storage: the list just doesn't persist
  }
  return next
}

export function clearRecent(): void {
  try {
    localStorage.removeItem(RECENT_KEY)
    window.dispatchEvent(new Event(RECENT_KEY))
  } catch {
    // nothing stored
  }
}

/** Where words match (the same line on /search and in a thread's search). The Mac still indexes old voice notes' transcripts. */
export const SEARCH_WORDS = 'Words match anywhere in a message, an old voice note or a file name.'

/** The threads whose name holds `word`, upper case and accents aside; archived ones stay out. */
export function threadsNamed<T extends { name: string; archived: boolean }>(threads: readonly T[], word: string): T[] {
  const want = foldQueryWords(word)
  return want ? threads.filter((t) => !t.archived && foldWords(t.name).includes(want)) : []
}
