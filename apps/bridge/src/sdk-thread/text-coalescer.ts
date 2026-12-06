// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ProviderTextDeltaCoalescer.ts @ a22a4f9bba (rewritten without Effect; THIRD_PARTY_NOTICES.md)
// Streamed text arrives as many tiny deltas. This buffers them per (turn, item) and hands the listener the text so far once per window,
// so the thread view gets a few large updates instead of hundreds of small ones. `complete` and `flushTurn` send the final update at once.
import type { Clock } from './port.ts'

/** The text of one item so far (not the delta). `completed` is true on the last update of an item. */
export type TextUpdate = { turnId: string; itemId: string; text: string; completed: boolean }

export type TextCoalescer = {
  /** Adds a delta to an item's buffer and makes sure a flush is due within the window. An empty delta does nothing. */
  append(input: { turnId: string; itemId: string; delta: string }): void
  /**
   * Ends one item: sends its last update (completed) now and forgets it. `finalText` wins over the buffer. An item with no text sends
   * nothing when `emitEmpty` is false (default true). Returns the final text.
   */
  complete(input: { turnId: string; itemId: string; finalText?: string; emitEmpty?: boolean }): string
  /** Ends every item of one turn (changed or not): each sends a completed update now and is forgotten. */
  flushTurn(turnId: string): void
  discardTurn(turnId: string): void
  /** Stops the timer and drops what is buffered. Nothing is sent after this. */
  close(): void
}

type Buffered = { turnId: string; itemId: string; text: string; dirty: boolean }

const keyOf = (turnId: string, itemId: string) => JSON.stringify([turnId, itemId])

export function makeTextCoalescer(p: {
  flushMs: number
  onUpdate: (u: TextUpdate) => void
  clock: Pick<Clock, 'setTimeout' | 'clearTimeout'>
}): TextCoalescer {
  const buffers = new Map<string, Buffered>()
  let timer: unknown = null
  let closed = false

  // The listener sees a snapshot taken before the first call, so an append made from inside it is kept for the next window.
  const drain = (keep: (b: Buffered) => boolean, completed: boolean) => {
    const out: TextUpdate[] = []
    for (const [key, b] of buffers) {
      if (!keep(b)) continue
      out.push({ turnId: b.turnId, itemId: b.itemId, text: b.text, completed })
      if (completed) buffers.delete(key)
      else b.dirty = false
    }
    for (const u of out) p.onUpdate(u)
  }

  const fire = () => {
    timer = null
    if (!closed) drain((b) => b.dirty, false)
  }

  return {
    append({ turnId, itemId, delta }) {
      if (closed || delta.length === 0) return
      const key = keyOf(turnId, itemId)
      const b = buffers.get(key)
      if (b) {
        b.text += delta
        b.dirty = true
      } else {
        buffers.set(key, { turnId, itemId, text: delta, dirty: true })
      }
      if (timer === null) timer = p.clock.setTimeout(fire, Math.max(1, p.flushMs))
    },
    complete({ turnId, itemId, finalText, emitEmpty = true }) {
      const key = keyOf(turnId, itemId)
      const text = finalText !== undefined ? finalText : (buffers.get(key)?.text ?? '')
      buffers.delete(key)
      if (!closed && (emitEmpty || text.length > 0)) p.onUpdate({ turnId, itemId, text, completed: true })
      return text
    },
    flushTurn(turnId) {
      if (!closed) drain((b) => b.turnId === turnId, true)
    },
    discardTurn(turnId) {
      for (const [key, b] of buffers) if (b.turnId === turnId) buffers.delete(key)
      if (buffers.size === 0 && timer !== null) {
        p.clock.clearTimeout(timer)
        timer = null
      }
    },
    close() {
      closed = true
      if (timer !== null) p.clock.clearTimeout(timer)
      timer = null
      buffers.clear()
    },
  }
}
