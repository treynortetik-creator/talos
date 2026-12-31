// A thread's `/context` answer: the SDK's own breakdown of the window, in everyday words, written as plain text (notifications, copy,
// search and an older page show it as it is) and read back into numbers (`readContextText`) for the card that draws it. The bridge writes,
// the web reads, and this one file holds both halves. Classified by the category's `kind` where the SDK gives it; a used category the
// table has no word for keeps its own name.

/** What the answer is written from: the SDK's usage reading, every field checked. */
export type ContextUsageIn = {
  totalTokens: number
  maxTokens: number
  categories?: { name: string; tokens: number; kind?: string; isDeferred?: boolean }[]
  memoryFiles?: { path: string; tokens: number }[]
}

/** A token count in words: 89000 is 89k, 1000000 is 1M. */
export const tokenWords = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n))

// what the SDK calls a used category (lowercased) -> the row it adds to
const ROWS: Record<string, string> = {
  messages: 'Conversation',
  'system tools': 'Tools',
  'mcp tools': 'Tools',
  'system prompt': 'Instructions',
  'mcp server instructions': 'Instructions',
  'memory files': 'Memory files',
  skills: 'Skills',
  'custom agents': 'Helpers',
}
const KEPT = 'Kept free for compacting'
const FREE = 'Free'
const FILES = 'Biggest memory files'
const ORDER = ['Conversation', 'Tools', 'Instructions', 'Memory files', 'Skills', 'Helpers']

/** The share of the window in words, rounded as the first line rounds it. */
const share = (t: number, max: number) => {
  const raw = (t / max) * 100
  return raw < 1 ? 'under 1%' : `${Math.min(100, Math.round(raw))}%`
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0

/** The table and the biggest memory files for a usage answer; '' when it carries no usable categories. */
export function contextDetail(u: ContextUsageIn): string {
  const used = new Map<string, number>()
  let buffer = 0
  let free = 0
  for (const c of Array.isArray(u.categories) ? u.categories : []) {
    if (!c || typeof c.name !== 'string' || !num(c.tokens) || c.isDeferred === true || c.kind === 'deferred') continue
    if (c.kind === 'buffer') buffer += c.tokens
    else if (c.kind === 'free') free += c.tokens
    else {
      const row = ROWS[c.name.trim().toLowerCase()] ?? c.name.trim()
      used.set(row, (used.get(row) ?? 0) + c.tokens)
    }
  }
  const rank = (r: string) => (ORDER.includes(r) ? 0 : 1)
  const rows = [...used].sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1])
  if (buffer) rows.push([KEPT, buffer])
  if (free) rows.push([FREE, free])
  if (rows.length === 0) return ''
  // a notice in a thread is plain text (no markdown): one line per row
  const table = rows.map(([n, t]) => `${n}: ${tokenWords(t)} (${share(t, u.maxTokens)})`)
  const files = (Array.isArray(u.memoryFiles) ? u.memoryFiles : [])
    .filter((f) => f && typeof f.path === 'string' && num(f.tokens))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5)
    .map((f) => ({ parts: f.path.split(/[\\/]/).filter(Boolean), tokens: f.tokens }))
    // two files of the same name (most people have two CLAUDE.md) are told apart by their folder
    .map((f, _i, all) => {
      const same = all.filter((o) => o.parts.at(-1) === f.parts.at(-1)).length > 1
      return `${f.parts.slice(same ? -2 : -1).join('/')}: ${tokenWords(f.tokens)}`
    })
  return [table.join('\n'), ...(files.length ? [`${FILES}\n${files.join('\n')}`] : [])].join('\n\n')
}

/** The same reading for /status and the /context card. */
export function contextPercent(u: ContextUsageIn): number | undefined {
  if (!Number.isFinite(u?.maxTokens) || !(u.maxTokens > 0) || !Number.isFinite(u.totalTokens) || u.totalTokens < 0)
    return undefined
  return Math.min(100, Math.round((u.totalTokens / u.maxTokens) * 100))
}

/** The whole `/context` answer: the total, then the rows. Undefined when the figures are no figure at all (the caller types the line in instead). */
export function contextText(u: ContextUsageIn): string | undefined {
  const percent = contextPercent(u)
  if (percent === undefined) return undefined
  const head = `This chat is ${percent}% full: ${tokenWords(u.totalTokens)} of ${tokenWords(u.maxTokens)} tokens`
  const detail = contextDetail(u)
  return detail ? `${head}\n\n${detail}` : head
}

/** A row of the card: a count and its share of the window (0 when the words say "under 1%"). */
export type ContextPart = { name: string; tokens: number; percent: number }
export type ContextReadout = {
  percent: number
  total: number
  window: number
  /** What fills the window, in the order of the list. */
  used: ContextPart[]
  kept?: ContextPart
  free?: ContextPart
  files: { name: string; tokens: number }[]
}

/** "97k", "1.2M", "700" as a count (rounded, as the words are); undefined when it is none. */
function wordsTokens(w: string): number | undefined {
  const m = /^(\d{1,7}(?:\.\d)?)([kM]?)$/.exec(w)
  return m ? Math.round(Number(m[1]) * ({ k: 1e3, M: 1e6 }[m[2] as 'k' | 'M'] ?? 1)) : undefined
}

const HEAD = /^This chat is (\d{1,3})% full: (\S+) of (\S+) tokens$/
const ROW = /^(.{1,60}): (\S+) \((under 1%|\d{1,3}%)\)$/
const FILE = /^(.{1,130}): (\S+)$/

/** The answer's text read back into numbers; undefined unless the whole text is what `contextText` writes (and has rows). */
export function readContextText(text: string): ContextReadout | undefined {
  const [head = '', rows = '', files, more] = text.split('\n\n')
  const h = HEAD.exec(head)
  const total = wordsTokens(h?.[2] ?? '')
  const window = wordsTokens(h?.[3] ?? '')
  if (!h || total === undefined || !window || !rows || more !== undefined) return undefined
  const parts: ContextPart[] = []
  for (const line of rows.split('\n')) {
    const m = ROW.exec(line)
    const tokens = wordsTokens(m?.[2] ?? '')
    if (!m || tokens === undefined) return undefined
    parts.push({ name: m[1] ?? '', tokens, percent: m[3] === 'under 1%' ? 0 : Number.parseInt(m[3] ?? '', 10) })
  }
  const last = (n: string) => (parts.at(-1)?.name === n ? parts.pop() : undefined)
  const free = last(FREE)
  const kept = last(KEPT)
  if (parts.length === 0 || parts.some((p) => p.name === FREE || p.name === KEPT)) return undefined
  const list: ContextReadout['files'] = []
  if (files !== undefined) {
    const [title, ...lines] = files.split('\n')
    if (title !== FILES || lines.length === 0) return undefined
    for (const line of lines) {
      const m = FILE.exec(line)
      const tokens = wordsTokens(m?.[2] ?? '')
      if (!m || tokens === undefined) return undefined
      list.push({ name: m[1] ?? '', tokens })
    }
  }
  return {
    percent: Number(h[1]),
    total,
    window,
    used: parts,
    ...(kept ? { kept } : {}),
    ...(free ? { free } : {}),
    files: list,
  }
}
