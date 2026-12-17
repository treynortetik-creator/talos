// A hello the hub refused only because the record has no pane for the thread (its entry is parked or failed with pane_pid 0)
// may be a real session the supervisor lost track of. The hub cannot place it, and must not take its word for where it is: it asks
// the supervisor to LOOK at that thread's pane (the `look` file, worker/files.ts writeLook), and the supervisor, which can read the
// pane, repairs the record or leaves it (worker-lifecycle/worker-repair.ts). The nudge carries no pid and asks for nothing else, and
// only a hello with the right nonce for the thread makes one; at most one a minute for a thread. The refused worker says hello
// again on its own (hub/client.ts), and the repaired record lets that one pass.
import { timingSafeEqual } from 'node:crypto'
import { supervisorFresh, threadSessionMode, type WorkersReadT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { readNonce, writeLook } from '../worker/files.ts'

/** The least time between two nudges for one thread. */
export const LOOK_NUDGE_EVERY_MS = 60_000

export class LookNudges {
  private readonly last = new Map<string, number>()

  constructor(private readonly ctx: BridgeContext) {}

  /** Nudges when this refused hello is the kind described above; returns whether it did. */
  maybe(h: { thread_id: string; nonce: string }, file: WorkersReadT | null): boolean {
    const { ctx } = this
    if (ctx.mode !== 'live' || threadSessionMode(ctx.config.config, h.thread_id) !== 'dedicated') return false
    if (!file || !supervisorFresh(file, ctx.clock.now())) return false // nobody is there to look
    const entry = file.threads[h.thread_id]
    if (!entry || entry.pane_pid > 0 || !['parked', 'failed'].includes(entry.state)) return false
    const nonce = readNonce(ctx.paths.home, h.thread_id)
    const a = Buffer.from(nonce ?? '')
    const b = Buffer.from(h.nonce)
    if (!nonce || a.length !== b.length || !timingSafeEqual(a, b)) return false // a wrong nonce nudges nothing
    const now = ctx.clock.now()
    const before = this.last.get(h.thread_id)
    if (before !== undefined && now >= before && now - before < LOOK_NUDGE_EVERY_MS) return false
    try {
      writeLook(ctx.paths.home, h.thread_id)
      this.last.set(h.thread_id, now) // only a nudge that was written counts: a failed write leaves the next hello free to ask
    } catch (e) {
      ctx.log.warn('hub: look nudge not written', { thread: h.thread_id, error: (e as Error).message })
      return false
    }
    ctx.log.info('hub: supervisor asked to look at a thread pane', { thread: h.thread_id, state: entry.state })
    return true
  }
}
