// The hub's half of a thread's turn that starts with the message itself (sdk-thread/first-turn.ts): the supervisor asks, and gets what the
// session's own `read_inbound` would have given, or nothing at all. Nothing, when anything else than the owner's own words and files waits,
// when Main took a message of the thread a moment ago (the session is to hear of that), or when it is too long: the session then reads.
import { HubFirstRead, leadThreadFor, neutralizeControlTags, threadSessionMode } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { receiptFrame } from '../frames-out.ts'
import { FIRST_REQUEST_MAX_CHARS, onlyOwnersWords } from '../main-inbound.ts'
import { isFleetLead } from '../peer/fleet.ts'
import { publishOwnerWaiting } from '../router/owner-waiting.ts'
import { originalId } from '../sent-again-id.ts'
import { threadLane } from '../session-lane.ts'
import { HANDLED_LOOK_BACK_MS, type InboundMessage, inboundResult, pointersFor } from '../tools/read-inbound.ts'
import { noteFirstReads } from '../worker/first-reads.ts'
import type { RouteRow, WorkerStore } from '../worker/store.ts'
import type { Conn } from './conn.ts'

/** Claims all that waits for `thread` in one step, or nothing: then undefined. */
function claimAll(ctx: BridgeContext, store: WorkerStore, thread: string, turn: string): RouteRow[] | undefined {
  return ctx.store.db
    .transaction(() => {
      const rows = store.unclaimed(thread)
      let chars = 0
      for (const { message_id, notification: n, held_files } of rows) {
        chars += JSON.stringify(n).length
        const own = onlyOwnersWords(n) && leadThreadFor(ctx.config.config, n.meta.thread_id ?? '') === thread
        const taken = (store.offer(message_id)?.taken_at ?? null) !== null
        if (!own || held_files || taken || chars > FIRST_REQUEST_MAX_CHARS) return undefined
      }
      if (rows.length === 0) return undefined
      const now = ctx.clock.now()
      for (const r of rows) store.claim(r.message_id, `worker:${thread}`, now)
      noteFirstReads(
        ctx.store.db,
        thread,
        turn,
        rows.map((r) => r.message_id),
      )
      return rows
    })
    .immediate()
}

function readFirst(ctx: BridgeContext, store: WorkerStore, thread: string, turn: string): string {
  if (ctx.mode !== 'live' || ctx.closing || !ctx.env.fewerRequests?.first) return ''
  ctx.config.refresh()
  const cfg = ctx.config.config
  if (threadSessionMode(cfg, thread) !== 'dedicated' || isFleetLead(cfg, thread)) return ''
  const now = ctx.clock.now()
  if (store.handledByMainSince(thread, now - HANDLED_LOOK_BACK_MS).length > 0) return ''
  const rows = claimAll(ctx, store, thread, turn)
  if (!rows) return ''
  const messages = rows.map(({ message_id: id, notification: note }) => {
    const msg: InboundMessage = { ...note, content: neutralizeControlTags(note.content) }
    const notes = pointersFor(ctx, note, threadLane(thread))
    if (notes.length) msg.notes = notes
    ctx.seen?.debt?.arm(thread, String(note.meta.thread_id ?? thread), id, msg.content, note.meta)
    const shown = originalId(id)
    if (shown.startsWith('m_')) ctx.transport.sendEphemeral(receiptFrame(now, shown, 'seen'))
    return msg
  })
  const [block] = inboundResult({ messages, already_handled_by_main: [] }).content
  return block?.type === 'text' ? block.text : ''
}

/** One line per connection, always answered. `prove`: why the asker is not this thread's supervisor, or null. */
export function onFirstRead(
  h: {
    ctx: BridgeContext
    store: WorkerStore
    write: (c: Conn, msg: Record<string, unknown>) => void
    prove: (thread: string, nonce: string) => string | null
  },
  c: Conn,
  raw: unknown,
): void {
  if (c.perm || c.thread || c.notified) return
  c.notified = true
  const m = HubFirstRead.safeParse(raw)
  let text = ''
  if (m.success) {
    const { thread_id: thread, nonce, turn, until } = m.data
    try {
      // the asker gives up at `until`: a claim made later would reach nobody
      if (!h.prove(thread, nonce) && h.ctx.clock.now() < until) text = readFirst(h.ctx, h.store, thread, turn)
    } catch (e) {
      h.ctx.log.warn('hub: first message not read', { thread, error: (e as Error).message })
    }
  }
  h.write(c, { t: 'first_read_result', id: m.success ? m.data.id : '', text })
  c.sock.end()
  if (text) publishOwnerWaiting(h.ctx, h.store)
}
