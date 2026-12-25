// Moving to another server. Every relay numbers its events from 1 and the app scrolls back from the lowest number it holds,
// so the numbers an earlier relay gave must go below every number of the one in use now: they become negative, in the order
// the timeline had them (history-store.ts `timelinePage`). Rows are only renumbered, never dropped, and the earlier number
// is kept in `seq_before_move`. A number once negative never changes again, so a device that cached it stays right.
//
// Nothing turns a renumbering back, so it takes proof, looked for at the relay's `ready`:
//   - its `relay_id` differs from the one the history was numbered by. A new address with the same id is the same relay;
//   - no id to compare (first start after the update, or a relay without one) and the history holds numbers above the
//     relay's newest: they are not this relay's;
//   - two rows carry one number, which one relay never gives (also a relay put back from a backup that uses numbers again;
//     a current one numbers on past what the Mac has seen, relay went-back.ts, so it never does).
// With the id and the address unchanged, a number above the relay's newest alone proves nothing: a reply posted over HTTP
// can be acked before the `ready` that was built without it is read.
// Rows of several relays in one stretch (the previous version ran in between) are split where numbering started again.
import type { HistoryStore } from './history-store.ts'
import type { Logger } from './log.ts'
import type { RelayHttp } from './relay-http.ts'

const KEY = 'history_relay'
/** Where renumbered rows start: far below any relay's numbers, with room above for every later move. */
const FIRST_NUMBER = -(2 ** 50)

/** `ord`: the last row that was there when this connection began; `keep`: replies the new relay has still to number. */
type Pending = { url: string; ord: number; keep: string[] }
type Memo = { url: string; id?: string; pending?: Pending }

function read(store: HistoryStore): Memo | undefined {
  try {
    const m = JSON.parse(store.kvGet(KEY) ?? 'null') as Memo | null
    return m && typeof m.url === 'string' ? m : undefined
  } catch {
    return undefined
  }
}

const write = (store: HistoryStore, memo: Memo) => store.kvSet(KEY, JSON.stringify(memo))

const one = (store: HistoryStore, sql: string, ...args: number[]): number =>
  (store.db.query(sql).get(...args) as { n: number | null } | null)?.n ?? 0

const lastOrd = (store: HistoryStore) => one(store, 'SELECT MAX(ord) AS n FROM messages')
const highest = (store: HistoryStore) => one(store, 'SELECT MAX(seq) AS n FROM messages')

/** Replies still without a number, waiting for an ack: the relay that acks them gives it. */
function waitingReplies(store: HistoryStore): string[] {
  return store.outboxList().flatMap((r) => {
    if (r.type !== 'reply') return []
    try {
      const { id } = (JSON.parse(r.json) as { message: { id: string } }).message
      return store.getMessage(id)?.seq === undefined ? [id] : []
    } catch {
      return []
    }
  })
}

type Row = { ord: number; thread_id: string; id: string; seq: number | null; kind: string | null }

/**
 * One relay's stretch, the rows up to `ord` not renumbered yet, gets negative numbers above those given before, keeping
 * timeline order. Card rows stay without one (the timeline places them by their card). Replies in `waiting` are
 * left out: the relay in use now numbers them.
 */
function renumberStretch(store: HistoryStore, ord: number, waiting: ReadonlySet<string>): number {
  const rows = store.db
    .query(
      `SELECT ord, thread_id, id, seq,
         CASE WHEN seq IS NULL AND json_valid(json) THEN json_extract(json, '$.kind') END AS kind
       FROM messages WHERE ord <= ? ORDER BY thread_id, ord`,
    )
    .all(ord) as Row[]
  const moving: Array<Row & { place: number }> = []
  let thread: string | undefined
  let last = Number.MIN_SAFE_INTEGER
  for (const r of rows) {
    if (r.thread_id !== thread) {
      thread = r.thread_id
      last = Number.MIN_SAFE_INTEGER
    }
    if (waiting.has(r.id)) continue // also once numbered: that ack can come while the relay is still asked who it is
    const place = r.seq ?? last
    if (r.seq !== null) last = r.seq
    if (r.seq === null ? r.kind !== 'card' : r.seq >= 0) moving.push({ ...r, place })
  }
  moving.sort((a, b) => a.place - b.place || a.ord - b.ord)
  const given = store.db.query('SELECT MAX(seq) AS n FROM messages WHERE seq < 0').get() as { n: number | null }
  let next = given.n ?? FIRST_NUMBER
  const numbered = moving.map((r) => ({ ord: r.ord, to: ++next }))
  const set = store.db.prepare(
    'UPDATE messages SET seq_before_move = COALESCE(seq_before_move, seq), seq = ? WHERE ord = ?',
  )
  try {
    // numbered in timeline order, written in row order: each page of the file is then visited once
    for (const r of numbered.sort((a, b) => a.ord - b.ord)) set.run(r.to, r.ord)
  } finally {
    set.finalize()
  }
  return numbered.length
}

/** Renumbers the stretches that end at each of `ends`, oldest first. One transaction: all or nothing. */
function renumberStretches(store: HistoryStore, ends: readonly number[], keep: readonly string[]): number {
  const waiting = new Set(keep)
  const rising = [...new Set(ends)].sort((a, b) => a - b)
  return store.db.transaction(() => rising.reduce((n, ord) => n + renumberStretch(store, ord, waiting), 0)).immediate()
}

/**
 * The last row of the old numbering when the relay's newest number (`serverSeq`) is below numbers held in the rows up to
 * `upTo`, or undefined when it is not. Rows after it that this relay already numbered (it was moved to before) stay.
 */
function behind(store: HistoryStore, serverSeq: number, upTo: number): number | undefined {
  const old = one(store, 'SELECT MAX(ord) AS n FROM messages WHERE ord <= ? AND seq > ?', upTo, serverSeq)
  if (old === 0) return undefined
  const fresh = one(
    store,
    'SELECT MIN(ord) AS n FROM messages WHERE ord > ? AND ord <= ? AND seq > 0 AND seq <= ?',
    old,
    upTo,
    serverSeq,
  )
  return fresh > 0 ? fresh - 1 : upTo
}

type Numbered = { ord: number; seq: number; author: string; at: string }

/** The first of `rising` that is `n` or more, by halving. */
function firstFrom(rising: readonly number[], n: number): number {
  let from = 0
  let to = rising.length
  while (from < to) {
    const mid = (from + to) >> 1
    if ((rising[mid] as number) < n) from = mid + 1
    else to = mid
  }
  return rising[from] ?? Number.POSITIVE_INFINITY
}

/**
 * Where numbering started again in the rows up to `upTo`: the last row of each earlier stretch. `proven` says another way
 * that two relays numbered these rows; without it two rows must carry one number.
 *
 * The owner's messages are stored in the order the relay numbered them. One numbered no higher than an earlier one, and
 * sent after it, starts again (one that is only late was sent before). Two rows with one number that no such start
 * separates get one at the largest drop between them, so a history that shows two relays is never left as it was.
 */
function restarts(store: HistoryStore, upTo: number, proven: boolean): number[] {
  // asked in SQL first: a history that never moved is then not read into memory
  const twice = 'SELECT 1 FROM messages WHERE seq > 0 AND ord <= ? GROUP BY seq HAVING COUNT(*) > 1 LIMIT 1'
  if (!proven && !store.db.query(twice).get(upTo)) return []
  const rows = store.db
    .query('SELECT ord, seq, author, created_at AS at FROM messages WHERE seq > 0 AND ord <= ? ORDER BY ord')
    .all(upTo) as Numbered[]
  const takenAt = new Map<number, number>()
  const twins: Array<{ lo: number; hi: number }> = []
  for (const r of rows) {
    const lo = takenAt.get(r.seq)
    if (lo === undefined) takenAt.set(r.seq, r.ord)
    else twins.push({ lo, hi: r.ord })
  }

  const owner = rows.flatMap((r, i) => (r.author === 'owner' ? [{ ...r, i }] : []))
  const ends: number[] = []
  let top: Numbered | undefined
  let after = 0 // the index of the row after the previous owner message
  for (const r of owner) {
    const again = top !== undefined && r.seq <= top.seq && Date.parse(r.at) > Date.parse(top.at)
    if (again) {
      // the answers between the two owner messages that already carry the low numbers belong to the new stretch
      let first = after
      while (first < r.i && (rows[first] as Numbered).seq > r.seq) first++
      ends.push((rows[first] as Numbered).ord - 1)
    }
    if (again || top === undefined || r.seq > top.seq) top = r
    after = r.i + 1
  }

  // `twins` rise by `hi`, so the last end made here is the only one of these a later pair could lie on
  const found = [...ends].sort((a, b) => a - b)
  let added = -1
  for (const { lo, hi } of twins) {
    if (added >= lo || firstFrom(found, lo) < hi) continue
    let fall = 0
    let at = hi
    for (let i = rows.findIndex((r) => r.ord === lo) + 1; i < rows.length && (rows[i] as Numbered).ord <= hi; i++) {
      const drop = (rows[i - 1] as Numbered).seq - (rows[i] as Numbered).seq
      if (drop > fall) {
        fall = drop
        at = (rows[i] as Numbered).ord
      }
    }
    added = at - 1
    ends.push(added)
  }
  return ends
}

/** Watches which relay numbered the history. `onReady` does what needs no network before it first awaits. */
export function historyRelay(
  store: HistoryStore,
  url: string,
  descriptor: () => ReturnType<RelayHttp['descriptor']>,
  log: Logger,
): { onReady(serverSeq: number): Promise<void> } {
  let identified = false
  // the rows there before this bridge dialled: whatever the relay numbered of them, its `ready` counts
  const atStart = lastOrd(store)

  const renumber = (ends: ReadonlyArray<number | undefined>, keep: readonly string[]) => {
    const found = ends.filter((e): e is number => e !== undefined)
    if (found.length === 0) return
    const rows = renumberStretches(store, found, keep)
    if (rows > 0) log.info('another server: earlier messages were given places before its own', { rows })
  }

  /** Before this connection is read: what the history itself proves. Returns the boundary still to be asked about. */
  const now = (serverSeq: number, ahead: boolean): Pending => {
    const memo = read(store)
    const keep = waitingReplies(store)
    if (!memo) {
      renumber(restarts(store, atStart, false), keep)
      renumber([behind(store, serverSeq, atStart)], keep)
    } else if (memo.url !== url && !memo.id) {
      const old = behind(store, serverSeq, lastOrd(store))
      if (old !== undefined) renumber([...restarts(store, old, true), old], keep)
    }
    const pending = memo?.pending?.url === url ? memo.pending : { url, ord: lastOrd(store), keep }
    write(store, {
      url: memo?.url ?? url,
      ...(memo?.id ? { id: memo.id } : {}),
      ...(identified && !ahead ? {} : { pending }),
    })
    return pending
  }

  return {
    async onReady(serverSeq) {
      try {
        // numbers above the relay's newest: ask again who it is, also after it was identified
        const ahead = highest(store) > serverSeq
        const pending = now(serverSeq, ahead)
        if (identified && !ahead) return
        const d = await descriptor()
        // no answer: the boundary stays kept, and the next `ready` asks again
        if (d.kind === 'unavailable' || store.closed) return
        const id = d.kind === 'found' ? d.descriptor.relay_id : undefined
        const memo = read(store)
        const otherId = !!id && !!memo?.id && id !== memo.id
        // a relay that no longer has a descriptor, at a new address: only its numbers can say
        const otherNumbers =
          !id && !!memo?.id && memo.url !== url && behind(store, serverSeq, pending.ord) !== undefined
        if (otherId || otherNumbers) {
          const ends = restarts(store, pending.ord, true)
          const old = behind(store, serverSeq, pending.ord)
          // with a restart found, the rows after the last one are already this relay's
          renumber(ends.length ? [...ends, old] : [old ?? pending.ord], pending.keep)
        } else {
          // the same relay, or one that cannot say: only two rows with one number show that it used numbers again
          renumber(restarts(store, lastOrd(store), false), waitingReplies(store))
        }
        // a relay without a descriptor at a new address: the old id says nothing about it
        const kept = id ?? (memo?.url === url ? memo.id : undefined)
        write(store, { url, ...(kept ? { id: kept } : {}) })
        identified = true
      } catch (e) {
        log.warn('old messages could not be given their places; tried again on the next connection', {
          error: (e as Error).message,
        })
      }
    },
  }
}
