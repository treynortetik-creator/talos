// The Mac is the card authority (spec 4.5). The ledger holds the binding the agent created; `card.resolve` is checked
// against it in a fixed order, and only then does the agent hear about it. The hash binds what the owner saw to what the
// agent is told; it cannot force the agent's later tool calls to match, which is what approved/<id>.json is for.
import {
  applyCardEdits,
  bindingFrom,
  type CardActionT,
  type CardBinding,
  type CardT,
  cardHistoryRow,
  checkEditAllowed,
  type ErrorCodeT,
  editedHash,
  isBridgeHandledCardKind,
  payloadHash,
} from '@talos-app/protocol'
import type { HistoryStore } from './history-store.ts'

export const MAX_RESOLVE_AGE_MS = 10 * 60_000

export type LedgerRow = {
  id: string
  thread_id: string
  binding: CardBinding
  payload_hash: string
  state: CardT['state']
  origin: string
  risk: string
  created_at: string
  expires_at: string
  resolved_at: string | null
  resolution: ResolutionRecord | null
  /** Who minted the card. Only `bridge` rows (schedule cards) are applied by the bridge itself (S3.4); `agent` is the default. */
  actor: CardActor
}

export type CardActor = 'agent' | 'bridge'

export type ResolutionRecord = {
  action: CardActionT
  at: string
  edited: boolean
  payload_hash: string
  note?: string
  /** The Mac's own clock when it took the decision; `at` is the owner's signed tap. */
  taken_at?: string
  /** Which device took the decision, for cards that say so (dialog cards). */
  by?: string
}

type RawRow = Omit<LedgerRow, 'binding' | 'resolution' | 'actor'> & {
  binding_json: string
  resolution_json: string | null
  actor: string
}

const toRow = (r: RawRow): LedgerRow => ({
  id: r.id,
  thread_id: r.thread_id,
  binding: JSON.parse(r.binding_json) as CardBinding,
  payload_hash: r.payload_hash,
  state: r.state,
  origin: r.origin,
  risk: r.risk,
  created_at: r.created_at,
  expires_at: r.expires_at,
  resolved_at: r.resolved_at,
  resolution: r.resolution_json ? (JSON.parse(r.resolution_json) as ResolutionRecord) : null,
  actor: r.actor === 'bridge' ? 'bridge' : 'agent',
})

export type ResolveInput = {
  card_id: string
  action: 'primary' | 'kill' | 'revise'
  payload_hash: string
  edited?: { fields: Array<{ key: string; value: string }>; body?: string } | undefined
  edited_hash?: string | undefined
  note?: string | undefined
  /** Frame timestamp (ISO, signed by the owner device). */
  ts: string
}

export type ResolveOutcome =
  | {
      ok: true
      row: LedgerRow
      approved: CardBinding
      approvedHash: string
      edited: boolean
      resolution: ResolutionRecord
    }
  | {
      ok: false
      code: Extract<
        ErrorCodeT,
        'card_not_pending' | 'card_expired' | 'card_hash_mismatch' | 'card_edit_forbidden' | 'stale'
      >
      reason: string
      row?: LedgerRow
      /** The card just became `expired` because of this attempt; the caller notifies the agent and the app. */
      newlyExpired?: boolean
    }

const TELLING_PREFIX = 'card_telling:'
/** `card_replaces:<new card>` = the card it was made to replace, kept only when that card was still pending then. */
const REPLACES_PREFIX = 'card_replaces:'
/** `card_maker:<card>` = the session whose `card` call made it (a thread session's thread, '' for Main). */
const MAKER_PREFIX = 'card_maker:'
/** `card_late:<card>` = `<until, ms>:<maker>`: a restart ended this approved card without knowing, and its maker may still say how it went. */
const LATE_PREFIX = 'card_late:'
export const LATE_REPORT_MS = 24 * 3_600_000
/** `card_again:<card>` = the cards (comma-separated) whose outcome was unknown when it was made and that it may be asking for again. */
const AGAIN_PREFIX = 'card_again:'
/** A destination row that says who sends, or how, and not who gets it: every mail of one account shares it. */
const SENDER_ROW = /^(from|sender|send(ing)? (as|from|with)|as|account|via|using|reply[- ]?to|signed[- ]by|subject)$/i
type Goes = Pick<CardBinding, 'destination'>
const valuesOf = (d: Goes['destination']) => [...new Set(d.map((r) => r.value.trim().toLowerCase()))].sort()
/** Who or what gets it. */
const recipients = (c: Goes) =>
  valuesOf(c.destination.filter((d) => !SENDER_ROW.test(d.label.trim().replace(/:$/, ''))))

export class CardLedger {
  constructor(private readonly store: HistoryStore) {}

  /**
   * Decisions whose hand-over to the agent started and has not returned. The marker is written in the same transaction as
   * `resolved` and holds the id of the frame that made the decision. One still here at startup means the process stopped
   * mid-write.
   */
  interrupted(): Array<{ cardId: string; frameId: string }> {
    const rows = this.store.db
      .query('SELECT key, value FROM kv WHERE key LIKE ? ORDER BY key')
      .all(`${TELLING_PREFIX}%`) as Array<{ key: string; value: string }>
    return rows.map((r) => ({ cardId: r.key.slice(TELLING_PREFIX.length), frameId: r.value }))
  }

  /** The hand-over returned (or does not apply): clear the marker. */
  settled(id: string) {
    this.store.kvDelete(`${TELLING_PREFIX}${id}`)
  }

  /**
   * `maker`: see MAKER_PREFIX; only the `card` tool gives it, so no other card can take a late report. `again`: `mayRepeat` of this card.
   * Of a card and the one that repeats it only one can end as done: a late report closes the new card, an OK on the new one ends the report.
   */
  create(card: CardT, actor: CardActor = 'agent', maker?: string, again: string[] = []): LedgerRow {
    const binding = bindingFrom(card)
    const hash = payloadHash(binding)
    if (hash !== card.payload_hash) throw new Error('card payload_hash does not match its binding')
    if (maker !== undefined) this.store.kvSet(`${MAKER_PREFIX}${card.id}`, maker)
    if (again.length > 0) this.store.kvSet(`${AGAIN_PREFIX}${card.id}`, again.join(','))
    if (actor === 'agent' && card.supersedes && this.get(card.supersedes)?.state === 'pending')
      this.store.kvSet(`${REPLACES_PREFIX}${card.id}`, card.supersedes)
    this.store.db
      .query(
        'INSERT INTO cards (id, thread_id, binding_json, payload_hash, state, origin, risk, created_at, expires_at, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        card.id,
        card.thread_id,
        JSON.stringify(binding),
        hash,
        'pending',
        card.origin,
        card.risk,
        card.created_at,
        card.expires_at,
        actor,
      )
    this.recordRow(card)
    return this.get(card.id) as LedgerRow
  }

  /**
   * A `kind:'card'` history row for the card, so search finds it by its title and summary (the `card` column,
   * docs/V2-FEATURES.md V3.1). Only what the card shows as its heading: never fields, body, payload or attachments.
   * Permission cards are skipped: their text is Claude Code's tool input (MCP-Apps M4.8). Best effort: a history write
   * that fails must not fail the card.
   */
  private recordRow(card: CardT) {
    if (card.kind === 'permission') return
    this.writeCardRow(card)
  }

  private writeCardRow(c: {
    id: string
    thread_id: string
    title: string
    summary?: string | undefined
    created_at: string
  }) {
    try {
      // Derived from the card id, so writing the row twice (a retry, a backfill racing a create) is one row, not two.
      this.store.addMessage(cardHistoryRow(c))
      return true
    } catch {
      // the card itself is stored; it is only missing from search and from other devices' history
      return false
    }
  }

  /**
   * Writes the history row for every ledger card that has none (not permission cards). Cards raised before the row
   * existed, or whose best-effort write failed, never got one; this heals them for search and for the Mac's own history.
   * It writes a bridge-only row (no relay seq): it does not push a frame, and the relay never holds it, so it does not by
   * itself put the card on another device (those learn of a card from `card.create` / `card.update`).
   * `since` is the history cutoff (an ISO time): a card older than it is left alone, so a short chat keeping time
   * does not have every restart write back the text the prune just removed. Idempotent: a card with its row is left alone.
   */
  backfillRows(since?: string): number {
    // Permission cards are excluded in SQL: they never have a row, and the thread scan below would run for each one.
    const missing = this.store.db
      .query(
        `SELECT binding_json FROM cards c WHERE json_extract(c.binding_json, '$.kind') != 'permission'
         AND (? IS NULL OR c.created_at >= ?)
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = 'm_' || substr(c.id, 3))
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = c.thread_id AND json_extract(m.json, '$.card_id') = c.id)`,
      )
      .all(since ?? null, since ?? null) as Array<{ binding_json: string }>
    let n = 0
    for (const r of missing) {
      const b = JSON.parse(r.binding_json) as CardBinding
      const row = this.get(b.id)
      if (!row || b.kind === 'permission') continue
      if (
        this.writeCardRow({
          id: b.id,
          thread_id: b.thread_id,
          title: b.title,
          summary: b.summary,
          created_at: row.created_at,
        })
      )
        n++
    }
    return n
  }

  get(id: string): LedgerRow | undefined {
    const r = this.store.db.query('SELECT * FROM cards WHERE id = ?').get(id) as RawRow | null
    return r ? toRow(r) : undefined
  }

  list(state?: CardT['state']): LedgerRow[] {
    const rows = (
      state
        ? this.store.db.query('SELECT * FROM cards WHERE state = ? ORDER BY created_at').all(state)
        : this.store.db.query('SELECT * FROM cards ORDER BY created_at').all()
    ) as RawRow[]
    return rows.map(toRow)
  }

  /**
   * Atomic transition `from` -> `to`. False when the card was not in `from` (someone else won the race). No transition leads
   * back to pending, so each one also erases the kept frames (`keepCardFrame`, `keepCardExplain`): a decided or expired card is
   * never resent.
   */
  private transition(
    id: string,
    from: CardT['state'],
    to: CardT['state'],
    resolvedAt?: string,
    resolution?: ResolutionRecord,
  ): boolean {
    const r = this.store.db
      .query(
        'UPDATE cards SET state = ?, resolved_at = COALESCE(?, resolved_at), resolution_json = COALESCE(?, resolution_json), frame_json = NULL, explain_json = NULL WHERE id = ? AND state = ?',
      )
      .run(to, resolvedAt ?? null, resolution ? JSON.stringify(resolution) : null, id, from)
    return r.changes === 1
  }

  /** pending -> expired. Returns true only for the call that made the change. */
  expire(id: string): boolean {
    return this.transition(id, 'pending', 'expired')
  }

  supersede(id: string): boolean {
    return this.transition(id, 'pending', 'superseded')
  }

  /** pending -> done, for a card nothing is left to ask on. A late tap is then told `done`, never that a newer card replaced it. */
  closeUnasked(id: string): boolean {
    return this.transition(id, 'pending', 'done')
  }

  /** Every card tied to `id` by replacement, in either direction and through other replacements; `id` itself left out. */
  private linked(id: string): string[] {
    const seen = new Set([id])
    // a Set iterates what is added to it on the way, so this walks the whole chain
    for (const at of seen) {
      const rows = this.store.db
        .query(
          `SELECT value AS other FROM kv WHERE key = ?1
           UNION SELECT substr(key, ?2) FROM kv WHERE key LIKE ?3 AND value = ?4`,
        )
        .all(`${REPLACES_PREFIX}${at}`, REPLACES_PREFIX.length + 1, `${REPLACES_PREFIX}%`, at) as Array<{
        other: string
      }>
      for (const r of rows) seen.add(r.other)
    }
    seen.delete(id)
    return [...seen]
  }

  /** A pending card tied to `id` by replacement (one being sent, or sent and not yet decided), if any. */
  pendingReplacement(id: string): LedgerRow | undefined {
    return this.linked(id)
      .map((other) => this.get(other))
      .find((row) => row?.state === 'pending')
  }

  /** The card tied to `id` by replacement that the owner decided, if any: the reason `id` can no longer be approved. */
  decidedReplacement(id: string): LedgerRow | undefined {
    return this.linked(id)
      .map((other) => this.get(other))
      .find((row) => row?.resolution && row.resolution.action !== 'expired')
  }

  /** resolved -> done | failed after the agent acted (`card_result`). */
  finish(id: string, ok: boolean): boolean {
    return this.transition(id, 'resolved', ok ? 'done' : 'failed')
  }

  /** done | failed -> resolved: undoes `finish` when the result could not be queued, so `card_result` can be called again. */
  reopen(id: string, ok: boolean): boolean {
    return this.transition(id, ok ? 'done' : 'failed', 'resolved')
  }

  /**
   * An approved card the restart just ended as "may not have reached your agent": the agent may have it after all and act on it, so the
   * session that made the card gets one report in. That records an outcome; it approves nothing and sends nothing again.
   */
  allowLateReport(id: string, nowMs: number) {
    const maker = this.store.kvGet(`${MAKER_PREFIX}${id}`)
    if (maker !== undefined) this.store.kvSet(`${LATE_PREFIX}${id}`, `${nowMs + LATE_REPORT_MS}:${maker}`)
  }

  /** True while `by` (a thread session's thread, '' for Main) may still report on the card. */
  lateReportOpen(id: string, by: string, nowMs: number): boolean {
    const [until, maker] = this.store.kvGet(`${LATE_PREFIX}${id}`)?.split(':') ?? []
    return maker === by && nowMs < Number(until) && this.get(id)?.state === 'failed'
  }

  /**
   * The cards of unknown outcome this new card may be asking for again. `ties`: the one it names (`supersedes`), those of the card it
   * replaces, and any of the same maker and kind for exactly the same recipients (with no destination at all: under the same title). A
   * report on one of them closes the new card, so nothing looser may tie. `ask`: these, or one that shares any destination value: the owner
   * is asked, whatever is always allowed.
   */
  mayRepeat(
    card: Pick<CardT, 'kind' | 'title' | 'destination' | 'supersedes'>,
    maker: string,
    nowMs: number,
  ): { ties: string[]; ask: boolean } {
    const named = card.supersedes ? [card.supersedes, ...this.repeats(card.supersedes)] : []
    const to = recipients(card)
    const all = valuesOf(card.destination)
    const ties: string[] = []
    let ask = false
    for (const k of this.store.kvKeys(LATE_PREFIX)) {
      const id = k.slice(LATE_PREFIX.length)
      const b = this.lateReportOpen(id, maker, nowMs) ? this.get(id)?.binding : undefined
      if (!b) continue
      const bare = all.length + b.destination.length === 0 && b.title === card.title
      const same = bare || (to.length > 0 && recipients(b).join('\n') === to.join('\n'))
      if (named.includes(id) || (b.kind === card.kind && same)) ties.push(id)
      else if (b.kind === card.kind && valuesOf(b.destination).some((v) => all.includes(v))) ask = true
    }
    return { ties, ask: ask || ties.length > 0 }
  }

  private repeats(id: string): string[] {
    return this.store.kvGet(`${AGAIN_PREFIX}${id}`)?.split(',') ?? []
  }

  /**
   * Takes the one late report: failed -> done, or failed for good. Undefined when there is none to take. `closed`: the open cards that asked
   * for the same again; it was done after all, so they can no longer be approved.
   */
  finishLate(id: string, by: string, ok: boolean, nowMs: number): { closed: string[] } | undefined {
    return this.store.db.transaction(() => {
      if (!this.lateReportOpen(id, by, nowMs)) return undefined
      this.store.kvDelete(`${LATE_PREFIX}${id}`)
      this.store.kvDelete(`${MAKER_PREFIX}${id}`)
      if (!ok) return { closed: [] }
      this.transition(id, 'failed', 'done')
      const newer = this.store.kvKeys(AGAIN_PREFIX).map((k) => k.slice(AGAIN_PREFIX.length))
      return { closed: newer.filter((n) => this.repeats(n).includes(id) && this.supersede(n)) }
    })()
  }

  /** Undoes `finishLate` when the report could not be queued, as `reopen` does for `finish`. */
  reopenLate(id: string, by: string, ok: boolean, nowMs: number, closed: string[]) {
    this.store.db.transaction(() => {
      for (const n of closed) this.transition(n, 'superseded', 'pending')
      if (ok) this.transition(id, 'done', 'failed')
      this.store.kvSet(`${MAKER_PREFIX}${id}`, by)
      this.allowLateReport(id, nowMs)
    })()
  }

  /**
   * resolved -> done for a card the owner killed or sent back for changes. Nothing runs for those, so no `card_result`
   * ever follows and the card would stay `resolved` for good. True when this call closed it. An approved card (primary)
   * is never touched: it is owed its result.
   */
  closeDecided(id: string): boolean {
    const r = this.store.db
      .query(
        `UPDATE cards SET state = 'done' WHERE state = 'resolved' AND id = ?
         AND json_extract(resolution_json, '$.action') IN ('kill', 'revise', 'expired')`,
      )
      .run(id)
    return r.changes === 1
  }

  /**
   * The ordered checks of spec 4.5: exists, pending, not expired, frame not older than 10 min, hash equal, edits allowed
   * and hashed right. (The owner signature was verified on the raw frame before this runs.) On success the card is set
   * `resolved` atomically, so a second resolve cannot also pass.
   */
  resolve(
    input: ResolveInput,
    nowMs: number,
    opts: { ageAtMs?: number; maxTapAgeMs?: number; frameId?: string; by?: string } = {},
  ): ResolveOutcome {
    const row = this.get(input.card_id)
    if (!row) return { ok: false, code: 'card_not_pending', reason: 'unknown_card' }
    if (row.state === 'expired') return { ok: false, code: 'card_expired', reason: 'expired', row }
    if (row.state !== 'pending') return { ok: false, code: 'card_not_pending', reason: `state_${row.state}`, row }
    // `!(now < expiry)`, not `now >= expiry`: an expiry that cannot be read is NaN, and every comparison with NaN is false,
    // which would leave the card open for good
    if (!(nowMs < Date.parse(row.expires_at))) {
      const newlyExpired = this.expire(row.id)
      return { ok: false, code: 'card_expired', reason: 'expired', row: this.get(row.id) as LedgerRow, newlyExpired }
    }
    // The longest a tap may wait, on this Mac's own clock, from the time the owner's device signed it (`maxTapAgeMs`). The
    // relay's stamp below is unsigned and cannot stretch it. Past it the card stays pending: nothing is expired or run.
    if (opts.maxTapAgeMs !== undefined && nowMs - Date.parse(input.ts) > opts.maxTapAgeMs)
      return { ok: false, code: 'stale', reason: 'tap_too_old', row }
    // The 10-minute rule judges how long the frame waited. A tap (a notification Approve, or a card.resolve from the app)
    // passes the moment the relay took it (`ageAtMs`), so a tap queued for a sleeping Mac still runs; the card's own expiry
    // above is always judged at `nowMs`.
    if ((opts.ageAtMs ?? nowMs) - Date.parse(input.ts) > MAX_RESOLVE_AGE_MS) {
      const newlyExpired = this.expire(row.id)
      return {
        ok: false,
        code: 'card_expired',
        reason: 'mac_offline_too_long',
        row: this.get(row.id) as LedgerRow,
        newlyExpired,
      }
    }
    if (input.payload_hash !== row.payload_hash)
      return { ok: false, code: 'card_hash_mismatch', reason: 'hash_mismatch', row }
    // The binding hashes allow_revise: the Mac enforces it even if an app sends REVISE anyway.
    if (input.action === 'revise' && !row.binding.allow_revise)
      return { ok: false, code: 'card_edit_forbidden', reason: 'revise_not_allowed', row }
    let approved = row.binding
    let approvedHash = row.payload_hash
    let edited = false
    if (input.edited) {
      if (input.action !== 'primary')
        return { ok: false, code: 'card_edit_forbidden', reason: 'edits_only_with_primary', row }
      const allowed = checkEditAllowed(row.binding, input.edited)
      if (!allowed.ok) return { ok: false, code: 'card_edit_forbidden', reason: allowed.reason, row }
      const expected = editedHash(row.binding, input.edited)
      if (input.edited_hash !== expected)
        return { ok: false, code: 'card_edit_forbidden', reason: 'edited_hash_mismatch', row }
      approved = applyCardEdits(row.binding, input.edited)
      approvedHash = expected
      edited = true
    } else if (input.edited_hash !== undefined) {
      return { ok: false, code: 'card_edit_forbidden', reason: 'edited_hash_without_edits', row }
    }
    // The decision is dated at the owner's signed tap, so a tap queued for a sleeping Mac lands in its own day, not the day
    // the Mac woke. The time is the sender's, so it is held between the card's creation and now (a bad value cannot put a
    // card in the future or before it existed); one that cannot be read falls back to now.
    const tapMs = Date.parse(input.ts)
    const createdMs = Date.parse(row.created_at)
    const atMs = Number.isFinite(tapMs)
      ? Math.min(Math.max(tapMs, Number.isFinite(createdMs) ? createdMs : tapMs), nowMs)
      : nowMs
    const at = new Date(atMs).toISOString()
    const resolution: ResolutionRecord = {
      action: input.action,
      at,
      edited,
      payload_hash: approvedHash,
      ...(input.note ? { note: input.note } : {}),
      taken_at: new Date(nowMs).toISOString(),
      ...(opts.by ? { by: opts.by } : {}),
    }
    const tells = row.actor === 'agent' && !isBridgeHandledCardKind(row.binding.kind)
    const won = this.store.db.transaction(() => {
      if (!this.transition(row.id, 'pending', 'resolved', resolution.taken_at, resolution)) return false
      // One decision per replacement: the others are retired in the same transaction, so a tap on one is card_not_pending
      for (const other of this.linked(row.id)) this.supersede(other)
      // the owner let it be done (again): the outcome of the card it repeats stays unknown for good, so there are never two "done"
      if (input.action === 'primary')
        for (const old of this.repeats(row.id)) {
          this.store.kvDelete(`${LATE_PREFIX}${old}`)
          this.store.kvDelete(`${MAKER_PREFIX}${old}`)
        }
      if (tells) this.store.kvSet(`${TELLING_PREFIX}${row.id}`, opts.frameId ?? '')
      return true
    })()
    if (!won) return { ok: false, code: 'card_not_pending', reason: 'lost_race', row: this.get(row.id) as LedgerRow }
    return { ok: true, row: this.get(row.id) as LedgerRow, approved, approvedHash, edited, resolution }
  }
}
