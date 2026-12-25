// How a typed query becomes SQL over msg_fts_v2. Ordinary words go to MATCH, exactly as buildFtsQuery writes them. A term with
// Chinese, Japanese or emoji (literalRuns) is looked for in the text the index stores, which is what the owner wrote: a LIKE
// over the rows the other terms leave, or over all of them. That scan grows with the history, which is kept for good. What the
// index itself finds for such a term (the start of a run, its accents folded) counts too, so nothing it found is lost.
import { hasWord, joinMatch, literalRuns, parseQueryTerms, type QueryTerm, termLiterals } from '@talos-app/protocol'
import { FTS_COLUMNS } from './schema.ts'

type Column = (typeof FTS_COLUMNS)[number]
export type QueryPlan = {
  /** The WHERE condition on msg_fts_v2 and its arguments. */
  where: string
  args: string[]
  /** The index's part of the query (bm25 and highlight need one), or null when every wanted term is looked up as written. */
  match: string | null
  /** Pieces of the wanted terms to highlight as written. */
  runs: string[]
  /** For a hit whose pieces are not there as written: what the index found it by. */
  typedMatch: string | null
  /** The columns this search may read. */
  columns: readonly Column[]
}

const SHARE_COLUMNS: readonly Column[] = ['share', 'share_names', 'share_files']
const like = (run: string) => `%${run.replace(/[\\%_]/g, '\\$&')}%`

/** Null when nothing is asked for (no words, or only excluded ones). `ownWords` leaves out what came with a shared page. */
export function planQuery(input: string, ownWords: boolean): QueryPlan | null {
  // The whole expression is scoped, NOT terms included, before ranking, counting and highlighting.
  const scope = (m: string) => (ownWords ? `-{${SHARE_COLUMNS.join(' ')}} : (${m})` : m)
  const columns = ownWords ? FTS_COLUMNS.filter((c) => !SHARE_COLUMNS.includes(c)) : FTS_COLUMNS
  const terms = parseQueryTerms(input).map((t) => ({ ...t, runs: literalRuns(t) }))
  // Beside a term looked up as written, a quoted term with nothing in it to find ("--") is dropped, as MATCH ignores it.
  const all = terms.some((t) => t.runs) ? terms.filter((t) => t.runs || /[\p{L}\p{N}\p{Co}]/u.test(t.text)) : terms
  if (!all.some((t) => !t.neg)) return null
  const literals = termLiterals(all)
  const pick = (keep: (t: (typeof all)[number]) => boolean): [QueryTerm[], string[]] => [
    all.filter(keep),
    literals.filter((_, k) => keep(all[k] as (typeof all)[number])),
  ]
  const parts: string[] = []
  const args: string[] = []
  const inIndex = (m: string) => {
    args.push(scope(m))
    return 'msg_fts_v2.rowid IN (SELECT rowid FROM msg_fts_v2 WHERE msg_fts_v2 MATCH ?)'
  }

  const plain = joinMatch(...pick((t) => !t.runs))
  if (plain) {
    parts.push('msg_fts_v2 MATCH ?')
    args.push(scope(plain))
  } else for (const l of pick((t) => !t.runs)[1]) parts.push(`NOT ${inIndex(l)}`) // only excluded words are left

  all.forEach((t, k) => {
    if (!t.runs) return
    const typed = hasWord(t.text) ? `${inIndex(literals[k] as string)} OR ` : ''
    const written = t.runs.map((run) => {
      args.push(...columns.map(() => like(run)))
      return `(${columns.map((c) => `msg_fts_v2.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`
    })
    parts.push(`${t.neg ? 'NOT ' : ''}(${typed}(${written.join(' AND ')}))`)
  })
  const typedOnly = pick((t) => !t.neg && t.runs !== null && hasWord(t.text))[1]
  return {
    where: parts.join(' AND '),
    args,
    match: plain && scope(plain),
    runs: all.flatMap((t) => (t.neg ? [] : (t.runs ?? []))),
    typedMatch: typedOnly.length ? scope(typedOnly.join(' OR ')) : null,
    columns,
  }
}
