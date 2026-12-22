// A message's undo point as the app sees it ("Undo to here"): its state rides on the message's delivered receipt
// and history rows. A late, replaced or pruned point updates the app with another receipt, only after delivery.
import { UNDO, UNDO_FEATURE, type UndoPointStateT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { receiptFrame } from '../frames-out.ts'
import type { UndoPoints } from './points.ts'
import { undoSince } from './switch.ts'

type Mark = { state: UndoPointStateT }

export class UndoMarks {
  private relayFeatures: readonly string[] = []
  constructor(
    private readonly ctx: BridgeContext,
    private readonly points: UndoPoints,
  ) {
    // A row means the message was delivered. NULL waits for a late point. Keep the last mark with the
    // message so even a quiet thread's ready point can be retired after a bridge restart.
    ctx.store.db.exec(`
      CREATE TABLE IF NOT EXISTS undo_marks (message_id TEXT PRIMARY KEY, state TEXT);
      CREATE INDEX IF NOT EXISTS undo_marks_ready ON undo_marks(message_id) WHERE state = 'ready';
      CREATE TRIGGER IF NOT EXISTS forget_undo_mark AFTER DELETE ON messages BEGIN
        DELETE FROM undo_marks WHERE message_id = OLD.id;
      END;
    `)
  }

  setRelayFeatures(features: readonly string[]): void {
    this.relayFeatures = features
    if (!this.on()) return
    // A disconnect can lose the ephemeral receipt. A ready mark without a ready point that counts is still due.
    const pending = this.ctx.store.db
      .query(`
      SELECT m.message_id FROM undo_marks m LEFT JOIN undo_points p ON p.message_id = m.message_id
      WHERE m.state = 'ready' AND (p.state IS NOT 'ready' OR p.created_at < ?)
    `)
      .all(undoSince(this.ctx.store)) as { message_id: string }[]
    this.changed(pending.map((m) => m.message_id))
  }

  on(): boolean {
    return UNDO.on && this.relayFeatures.includes(UNDO_FEATURE)
  }

  private last(id: string) {
    return this.ctx.store.db.query('SELECT state FROM undo_marks WHERE message_id = ?').get(id) as {
      state: UndoPointStateT | null
    } | null
  }

  private remember(id: string, mark: Mark | undefined): void {
    try {
      this.ctx.store.db
        .query('INSERT OR REPLACE INTO undo_marks (message_id, state) VALUES (?, ?)')
        .run(id, mark?.state ?? null)
    } catch (e) {
      // The original delivery receipt must still go out if the bookkeeping write fails.
      this.ctx.log.warn('undo mark not kept', { error: (e as Error).message })
    }
  }

  /** A missing field would leave a cached ready action intact. Retire it explicitly on history rows too. */
  of(messageId: string): Mark | undefined {
    if (!this.on()) return undefined
    const row = this.points.get(messageId)
    if (row?.state === 'ready' && row.created_at < undoSince(this.ctx.store)) return { state: 'not_saved' }
    if (row) return { state: row.state }
    const state = this.last(messageId)?.state
    return state ? { state: state === 'ready' ? 'not_saved' : state } : undefined
  }

  delivered(messageId: string): Mark | undefined {
    if (!this.on()) return undefined
    const mark = this.of(messageId)
    this.remember(messageId, mark)
    return mark
  }

  changed(messageIds: readonly string[]): void {
    if (!this.on()) return
    for (const id of messageIds) {
      const last = this.last(id)
      if (!last) continue
      const mark = this.of(id)
      if (!mark || last.state === mark.state) continue
      if (this.ctx.transport.sendEphemeral(receiptFrame(this.ctx.clock.now(), id, 'delivered', mark)))
        this.remember(id, mark)
    }
  }
}
