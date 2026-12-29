// search.query and the context-view paging. Raw owner input never reaches MATCH:
// `planQuery` makes every term a quoted literal or a LIKE pattern, always a bound parameter.

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  type FrameOf,
  type MessageT,
  newUlid,
  runPattern,
  SEARCH_LIMITS,
  type SearchHitT,
  type SearchMatchInT,
} from '@talos-app/protocol'
import type { HistoryStore } from '../history-store.ts'
import { say } from '../owner-words.ts'
import { ReadError, type SearchService } from '../v2-seams.ts'
import { clean, namedAttachments, SENTINEL_CLOSE, SENTINEL_OPEN } from './columns.ts'
import { FILE_BREAK, LEGACY_FILE_BREAK } from './files.ts'
import type { SearchIndexer } from './indexer.ts'
import { planQuery, type QueryPlan } from './plan.ts'
import { BM25_WEIGHTS, FTS_COLUMNS } from './schema.ts'

const DAY = 24 * 3600_000
const SNIPPET_MAX = 300
const MATCH_IN: Record<(typeof FTS_COLUMNS)[number], SearchMatchInT> = {
  text: 'text',
  share: 'text',
  transcript: 'transcript',
  names: 'attachment_name',
  files: 'attachment_text',
  card: 'card',
  share_names: 'attachment_name',
  share_files: 'attachment_text',
}

type Body = Awaited<ReturnType<SearchService['query']>>
type Cand = { ord: number; bm: number; created_at: string }
type Filters = FrameOf<'search.query'>['filters']

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const unb64 = (s: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}
const qhash = (match: string, filters: Filters, sort: string) =>
  createHash('sha1')
    .update(JSON.stringify([match, filters, sort]))
    .digest('base64url')
    .slice(0, 12)

/** WHERE parts for the filters, joined to `messages m`. */
function filterSql(f: Filters): { sql: string; args: Array<string | number> } {
  const parts: string[] = []
  const args: Array<string | number> = []
  if (f.thread_ids.length) {
    parts.push(`m.thread_id IN (${f.thread_ids.map(() => '?').join(',')})`)
    args.push(...f.thread_ids)
  }
  if (f.from === 'owner') parts.push("m.author = 'owner' AND COALESCE(json_extract(m.json,'$.via'),'app') != 'share'")
  else if (f.from === 'agent') parts.push("m.author IN ('agent','system')")
  if (typeof f.has_file === 'boolean') {
    const hasFile = `EXISTS (SELECT 1 FROM json_each(m.json,'$.attachments') a
      WHERE (json_type(a.value,'$.role') IS NULL OR json_extract(a.value,'$.role')='attachment')
      AND json_extract(a.value,'$.kind')!='voice_note')`
    parts.push(f.has_file ? hasFile : `NOT ${hasFile}`)
  }
  if (f.after) {
    parts.push('julianday(m.created_at) >= julianday(?)')
    args.push(f.after)
  }
  if (f.before) {
    parts.push('julianday(m.created_at) <= julianday(?)')
    args.push(f.before)
  }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', args }
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** The word indexed between two files' texts is bookkeeping: it never reaches a snippet. */
function withoutFileBreaks(highlighted: string): string {
  return highlighted.replace(FILE_BREAK_RE, ' ')
}
const FILE_BREAK_RE = new RegExp(
  `\\s*${SENTINEL_OPEN}?(?:${FILE_BREAK}|${LEGACY_FILE_BREAK})${SENTINEL_CLOSE}?\\s*`,
  'g',
)

/** Plain text window around the first sentinel, and the [start,end) marks inside it (UTF-16 offsets, after stripping). */
export function windowOf(highlighted: string): { snippet: string; marks: Array<[number, number]> } {
  const flat = highlighted.replace(/\s/g, ' ')
  const first = flat.indexOf(SENTINEL_OPEN)
  let start = Math.max(0, first - 60)
  if (start > 0) {
    // start on a word boundary when one is close
    const sp = flat.indexOf(' ', start)
    if (sp >= 0 && sp < first) start = sp + 1
  }
  // A window never begins or ends inside one character as the reader sees it (a flag, a ZWJ family, a skin-tone emoji, a
  // surrogate pair): a start inside one moves back to its beginning, an end that would cut one leaves it out. The text is
  // segmented lazily from a safe boundary (a space always ends a character) and only as far as the walk goes, so a long
  // file text costs nothing and a window full of highlights cannot outrun the segmenting.
  let base = start > 0 ? flat.lastIndexOf(' ', start - 1) : 0
  if (base < 0 || start - base > 256) base = Math.max(0, start - 256)
  const cells = GRAPHEMES.segment(flat.slice(base))[Symbol.iterator]()
  let cell = cells.next()
  while (!cell.done && base + cell.value.index + cell.value.segment.length <= start) cell = cells.next()
  if (!cell.done) start = base + cell.value.index
  // sentinels do not count toward the length
  let out = ''
  let plain = 0
  const marks: Array<[number, number]> = []
  let open = -1
  let i = start
  const lead1 = start > 0 ? 1 : 0
  walk: while (!cell.done && plain < SNIPPET_MAX) {
    const segment = cell.value.segment
    if (segment.includes(SENTINEL_OPEN) || segment.includes(SENTINEL_CLOSE)) {
      // a character that holds a sentinel is taken a code point at a time, so a mark is never lost inside one
      for (const ch of segment) {
        if (ch === SENTINEL_OPEN) open = plain + lead1
        else if (ch === SENTINEL_CLOSE) {
          if (open >= 0 && marks.length < 20) marks.push([open, plain + lead1])
          open = -1
        } else {
          if (plain + ch.length > SNIPPET_MAX) break walk
          out += ch
          plain += ch.length
        }
        i += ch.length
      }
    } else {
      if (plain + segment.length > SNIPPET_MAX) break
      out += segment
      plain += segment.length
      i += segment.length
    }
    cell = cells.next()
  }
  if (open >= 0 && marks.length < 20) marks.push([open, plain + (start > 0 ? 1 : 0)])
  const lead = start > 0 ? '…' : ''
  const trail = i < flat.length && flat.slice(i).replace(/[]/g, '').trim() ? '…' : ''
  return { snippet: `${lead}${out}${trail}`, marks }
}

const HIGHLIGHTED = new RegExp(`(${SENTINEL_OPEN}[^${SENTINEL_CLOSE}]*${SENTINEL_CLOSE})`)

/** Puts the highlight sentinels around each run as well, outside what is highlighted already. */
function markRuns(text: string, patterns: RegExp[]): string {
  let out = text
  for (const p of patterns)
    out = out
      .split(HIGHLIGHTED)
      .map((part, i) => (i % 2 ? part : part.replace(p, `${SENTINEL_OPEN}$&${SENTINEL_CLOSE}`)))
      .join('')
  return out
}

export type QueryDeps = {
  db: Database
  store: HistoryStore
  indexer: SearchIndexer
  now: () => number
  /** Test seam: the 1.5 s budget. */
  budgetMs?: number
}

export function createQuery(d: QueryDeps) {
  const { db } = d
  const budget = d.budgetMs ?? SEARCH_LIMITS.budgetMs
  /** Relevance rankings kept for Show more: key -> the ords in the order the first page ranked them. */
  const snapshots = new Map<string, { ords: number[]; at: number; hash: string }>()
  const SNAPSHOT_TTL_MS = 10 * 60_000
  const SNAPSHOT_MAX = 50

  // Local file contents still queued also mean the index is catching up.
  const filesPending = (): boolean =>
    db.query("SELECT 1 FROM fts_files_v2 WHERE state = 'pending' LIMIT 1").get() !== null

  const indexState = (): 'ready' | 'indexing' | 'dirty' =>
    d.indexer.dirty() ? 'dirty' : d.indexer.behind() > 0 || filesPending() ? 'indexing' : 'ready'

  function candidates(plan: QueryPlan, f: Filters, order: 'bm' | 'ord', after: number | null, limit: number): Cand[] {
    const fs = filterSql(f)
    // Without a word in the index there is nothing to rank by: the newest come first. Newest needs no score at all, and
    // `rowid DESC` is the order the index is read in, so it stops at the limit. Scoring there (or sorting by m.ord) would
    // visit every match, and a common word matches most of a long history.
    const bm = order === 'ord' || plan.match === null ? '-1.0' : `bm25(msg_fts_v2, ${BM25_WEIGHTS})`
    const sql = `SELECT msg_fts_v2.rowid AS ord, ${bm} AS bm, m.created_at AS created_at
      FROM msg_fts_v2 JOIN messages m ON m.ord = msg_fts_v2.rowid
      WHERE ${plan.where}${fs.sql}${after !== null ? ' AND msg_fts_v2.rowid < ?' : ''}
      ORDER BY ${order === 'bm' ? 'bm ASC, julianday(m.created_at) DESC, m.ord DESC' : 'msg_fts_v2.rowid DESC'} LIMIT ?`
    const args: Array<string | number> = [...plan.args, ...fs.args, ...(after !== null ? [after] : []), limit]
    return db.query(sql).all(...args) as Cand[]
  }

  /** The row's columns, with the sentinels around what `match` finds in them (none without a match). */
  function columnsFor(ord: number, match: string | null): Record<string, string> | null {
    const cols = FTS_COLUMNS.map((c, i) =>
      match === null
        ? `${c} AS c${i}`
        : `highlight(msg_fts_v2, ${i}, '${SENTINEL_OPEN}', '${SENTINEL_CLOSE}') AS c${i}`,
    ).join(', ')
    return db
      .query(`SELECT ${cols} FROM msg_fts_v2 WHERE ${match === null ? '' : 'msg_fts_v2 MATCH ? AND '}rowid = ?`)
      .get(...(match === null ? [ord] : [match, ord])) as Record<string, string> | null
  }

  function hitFor(c: Cand, plan: QueryPlan, patterns: RegExp[]): SearchHitT | null {
    let row = columnsFor(c.ord, plan.match)
    if (row && patterns.length) {
      for (const name of plan.columns) {
        const key = `c${FTS_COLUMNS.indexOf(name)}`
        row[key] = markRuns(row[key] ?? '', patterns)
      }
      const marked = Object.values(row).some((v) => v.includes(SENTINEL_OPEN))
      if (!marked && plan.typedMatch) row = columnsFor(c.ord, plan.typedMatch) ?? row
    }
    const mrow = db.query('SELECT json, seq FROM messages WHERE ord = ?').get(c.ord) as {
      json: string
      seq: number | null
    } | null
    if (!row || !mrow) return null
    let msg: MessageT
    try {
      msg = JSON.parse(mrow.json) as MessageT
    } catch {
      return null // one unreadable stored row must not hide the healthy hits
    }
    let col = FTS_COLUMNS.findIndex((_, i) => (row[`c${i}`] ?? '').includes(SENTINEL_OPEN))
    if (col < 0) col = 0 // matched only through a NOT-free structure we cannot highlight: show the start of the text
    const colName = FTS_COLUMNS[col] as (typeof FTS_COLUMNS)[number]
    const raw = withoutFileBreaks(row[`c${col}`] ?? '')
    const { snippet, marks } = windowOf(raw)
    const hit: SearchHitT = {
      message_id: msg.id,
      thread_id: msg.thread_id,
      seq: mrow.seq ?? msg.seq ?? null,
      author: msg.author,
      kind: msg.kind,
      via: msg.via ?? 'app',
      created_at: msg.created_at,
      match_in: MATCH_IN[colName],
      snippet,
      marks,
      ...(msg.heartbeat ? { heartbeat: true as const } : {}),
    }
    if (colName === 'names' || colName === 'share_names') {
      let offset = raw.indexOf(SENTINEL_OPEN)
      for (const a of namedAttachments(msg)) {
        const length = clean(a.name).length
        if (offset < length) {
          hit.attachment = { media_id: a.media_id, name: a.name, mime: a.mime, kind: a.kind }
          break
        }
        offset -= length + 1 // names are indexed with one newline between them
      }
    }
    return hit
  }

  function countCap(plan: QueryPlan, f: Filters): number {
    const fs = filterSql(f)
    const r = db
      .query(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM msg_fts_v2 JOIN messages m ON m.ord = msg_fts_v2.rowid WHERE ${plan.where}${fs.sql} LIMIT ${SEARCH_LIMITS.totalEstimateCap})`,
      )
      .get(...plan.args, ...fs.args) as { n: number }
    return r.n
  }

  return {
    indexState,

    async query(f: FrameOf<'search.query'>): Promise<Body> {
      const t0 = Date.now()
      const plan = planQuery(f.q, f.filters.from !== 'any')
      const empty = (): Body => ({
        hits: [],
        next_cursor: null,
        total_estimate: 0,
        took_ms: Date.now() - t0,
        index: indexState(),
      })
      if (!plan) return empty()
      const hash = qhash(JSON.stringify([plan.where, plan.args]), f.filters, f.sort)
      let cur: Record<string, unknown> | null = null
      if (f.cursor) {
        cur = unb64(f.cursor)
        if (!cur || cur.h !== hash || cur.s !== f.sort)
          throw new ReadError('bad_query', 'That page belongs to another search.')
      }
      try {
        let picked: Cand[]
        let next: string | null
        let total: number
        if (f.sort === 'newest') {
          const after = cur && typeof cur.o === 'number' ? cur.o : null
          const prior = cur && typeof cur.n === 'number' ? cur.n : 0
          const allowance = Math.max(0, SEARCH_LIMITS.newestCap - prior)
          const take = Math.min(f.limit, allowance)
          const rows = candidates(plan, f.filters, 'ord', after, take + 1)
          const more = rows.length > take && prior + take < SEARCH_LIMITS.newestCap
          picked = rows.slice(0, take)
          const last = picked[picked.length - 1]
          next = more && last ? b64({ o: last.ord, s: 'newest', h: hash, n: prior + picked.length }) : null
          total = countCap(plan, f.filters)
        } else {
          // The first page keeps its ranking (the order of the ords) under a short key that the cursor carries. Later pages
          // page through that kept order, so a row re-indexed between two pages (a transcript or file text arrives, or an
          // edit, a delete) cannot move the offset and make a page repeat one hit or skip another. Pages are cut by snapshot
          // position. A cursor whose snapshot has gone (restart, expiry, eviction) cannot be paged faithfully, so it is
          // answered with "results changed" and never ranked again.
          const nowMs = d.now()
          let kept: { ords: number[]; at: number; hash: string } | undefined
          if (cur && typeof cur.k === 'string') {
            kept = snapshots.get(cur.k)
            if (!kept || kept.hash !== hash || nowMs - kept.at >= SNAPSHOT_TTL_MS) {
              snapshots.delete(cur.k)
              throw new ReadError('bad_query', 'Those results changed. Search again.')
            }
            // using a snapshot keeps it alive and moves it to the back of the eviction order
            kept.at = nowMs
            snapshots.delete(cur.k)
            snapshots.set(cur.k, kept)
          }
          const seen = cur && typeof cur.m === 'number' ? cur.m : null
          const off = cur && typeof cur.o === 'number' ? cur.o : 0
          if (kept) {
            // cut the page by snapshot position first; a row that no longer matches drops out of this page only
            const page = kept.ords.slice(off, off + f.limit)
            const where = `${plan.where} AND m.ord IN (SELECT value FROM json_each(?))`
            const args = [...plan.args, JSON.stringify(page)]
            const rows = candidates({ ...plan, where, args }, f.filters, 'ord', null, page.length)
            const byOrd = new Map(rows.map((r) => [r.ord, r]))
            picked = page.flatMap((o) => byOrd.get(o) ?? [])
            total = countCap(plan, f.filters)
            next =
              off + f.limit < kept.ords.length
                ? b64({ o: off + f.limit, s: 'relevance', h: hash, m: seen ?? 0, k: cur?.k })
                : null
          } else {
            const all = candidates(plan, f.filters, 'bm', null, SEARCH_LIMITS.relevanceCap)
            const newest = seen ?? all.reduce((m, r) => Math.max(m, r.ord), 0)
            const rows = seen === null ? all : all.filter((r) => r.ord <= seen)
            const scored = rows
              .map((r) => ({ r, score: -r.bm / (1 + Math.max(0, nowMs - Date.parse(r.created_at)) / DAY / 30) }))
              .sort(
                (a, b) =>
                  b.score - a.score ||
                  (a.r.created_at < b.r.created_at ? 1 : a.r.created_at > b.r.created_at ? -1 : b.r.ord - a.r.ord),
              )
              .map((x) => x.r)
            let key: string | null = null
            if (scored.length > f.limit) {
              key = newUlid().slice(-10)
              snapshots.set(key, { ords: scored.map((r) => r.ord), at: nowMs, hash })
              while (snapshots.size > SNAPSHOT_MAX) snapshots.delete(snapshots.keys().next().value as string)
            }
            picked = scored.slice(off, off + f.limit)
            next =
              off + f.limit < scored.length
                ? b64({ o: off + f.limit, s: 'relevance', h: hash, m: newest, ...(key ? { k: key } : {}) })
                : null
            total = countCap(plan, f.filters)
          }
        }
        if (Date.now() - t0 > budget) throw new ReadError('search_unavailable', 'Search took too long. Try again.')
        const patterns = plan.runs.map(runPattern)
        const hits = picked.map((c) => hitFor(c, plan, patterns)).filter((h): h is SearchHitT => h !== null)
        if (Date.now() - t0 > budget) throw new ReadError('search_unavailable', 'Search took too long. Try again.')
        return { hits, next_cursor: next, total_estimate: total, took_ms: Date.now() - t0, index: indexState() }
      } catch (e) {
        if (e instanceof ReadError) throw e
        throw new ReadError(
          'search_unavailable',
          say({ mac: 'Search is not ready on this Mac.', linux: 'Search is not ready on this computer.' }),
        )
      }
    },

    /** The context view's three keys, paged on `ord` inside the anchor's thread. */
    history(f: FrameOf<'history.request'>): { messages: MessageT[]; hasMore: boolean; hasNewer: boolean } | null {
      const id = f.around_id ?? f.before_id ?? f.after_id
      if (id === undefined) return null
      const a = db.query('SELECT ord, thread_id FROM messages WHERE id = ?').get(id) as {
        ord: number
        thread_id: string
      } | null
      if (!a || a.thread_id !== f.thread_id) return { messages: [], hasMore: false, hasNewer: false }
      const rowsOf = (sql: string, ...args: Array<number | string>) =>
        (db.query(sql).all(...args) as Array<{ json: string; seq: number | null }>).flatMap((r) => {
          try {
            const m = JSON.parse(r.json) as MessageT
            if (r.seq !== null) m.seq = r.seq
            return [m]
          } catch {
            return [] // skip an unreadable stored row, keep its healthy neighbours
          }
        })
      const older = (limit: number) =>
        rowsOf(
          'SELECT json, seq FROM messages WHERE thread_id = ? AND ord < ? ORDER BY ord DESC LIMIT ?',
          a.thread_id,
          a.ord,
          limit + 1,
        )
      const newer = (from: number, limit: number) =>
        rowsOf(
          'SELECT json, seq FROM messages WHERE thread_id = ? AND ord > ? ORDER BY ord ASC LIMIT ?',
          a.thread_id,
          from,
          limit + 1,
        )
      if (f.before_id !== undefined) {
        const rows = older(f.limit)
        return { messages: rows.slice(0, f.limit).reverse(), hasMore: rows.length > f.limit, hasNewer: true }
      }
      if (f.after_id !== undefined) {
        const rows = newer(a.ord, f.limit)
        return { messages: rows.slice(0, f.limit), hasMore: true, hasNewer: rows.length > f.limit }
      }
      const side = Math.max(1, Math.floor(f.limit / 2))
      const before = older(side)
      const self = rowsOf('SELECT json, seq FROM messages WHERE ord = ?', a.ord)
      const after = newer(a.ord, side)
      return {
        messages: [...before.slice(0, side).reverse(), ...self, ...after.slice(0, side)],
        hasMore: before.length > side,
        hasNewer: after.length > side,
      }
    },
  }
}
