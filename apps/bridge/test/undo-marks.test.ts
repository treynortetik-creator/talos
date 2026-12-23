// A message's undo point on its receipt (undo/marks.ts): sent only to a relay that says undo/1; one recorded after the
// receipt went, or replaced since (another folder), goes on a second `delivered` receipt; never one before delivery.
import { describe, expect, test } from 'bun:test'
import { UNDO_FEATURE } from '@talos-app/protocol'
import type { BridgeContext } from '../src/context.ts'
import { HistoryStore } from '../src/history-store.ts'
import { nullLogger } from '../src/log.ts'
import { UndoMarks } from '../src/undo/marks.ts'
import { UndoPoints } from '../src/undo/points.ts'
import { undoOn } from './undo-on.ts'

undoOn()

function rig() {
  const store = new HistoryStore(':memory:')
  const { db } = store
  const points = new UndoPoints(db)
  const sent: Array<Record<string, unknown>> = []
  const ctx = {
    store,
    log: nullLogger,
    clock: { now: () => Date.now() },
    transport: {
      sendEphemeral: (f: Record<string, unknown>) => {
        sent.push(f)
        return true
      },
    },
  } as unknown as BridgeContext
  const marks = new UndoMarks(ctx, points)
  marks.setRelayFeatures([UNDO_FEATURE])
  const record = (id: string, state: 'ready' | 'not_saved', replace = false) =>
    points.record(
      {
        message_id: id,
        thread_id: 'general',
        turn: id,
        snapshot:
          state === 'ready'
            ? { state: 'ready', kind: 'copy', root: '/tmp/x', path: '/tmp/undo/x' }
            : { state: 'not_saved', kind: 'copy', root: '/tmp/x', why: 'test' },
        at: Date.now(),
      },
      { replace },
    )
  return { marks, sent, record, ctx, points }
}
const M1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T40Q'

describe('UndoMarks', () => {
  test('a point recorded before delivery rides on the receipt; nothing more is sent', () => {
    const { marks, sent, record } = rig()
    record(M1, 'ready')
    marks.changed([M1]) // before delivery: nothing to send yet
    expect(sent).toHaveLength(0)
    expect(marks.delivered(M1)).toEqual({ state: 'ready' })
    marks.changed([M1])
    expect(sent).toHaveLength(0)
  })

  test('a failed mark write still lets the delivered receipt go out', () => {
    const { ctx, marks, record } = rig()
    record(M1, 'ready')
    ctx.store.db.exec(
      "CREATE TRIGGER fail_mark BEFORE INSERT ON undo_marks BEGIN SELECT RAISE(ABORT, 'write failed'); END",
    )
    expect(marks.delivered(M1)).toEqual({ state: 'ready' })
  })
})
