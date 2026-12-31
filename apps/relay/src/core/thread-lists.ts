// The last `session.thread_inventory` frame the Mac sent for each thread, kept in memory only, so an app that connects after the Mac sent it
// is handed it right after its own `ready` (an app that listed SESSION_THREAD_COMMANDS_FEATURE only). Never stored on disk, never durable or
// acked by seq; dropped when the Mac's socket closes (its next hello sends the lists again). The Mac says nothing when a thread's list is
// gone (deleted, or its session restarted), it only stops sending it: a list not sent again for KEPT_THREAD_LIST_MS is dropped, and one whose
// thread left the config goes with that config, so a new thread with the same id never gets it. Bounded: one text per thread, at most MAX_KEPT
// threads (the oldest goes), each already under the frame cap the relay holds every frame to.
import { LISTS_HELD_RESEND_MS } from '@talos-app/protocol'
import type { Clock } from '../services.ts'

export const MAX_KEPT_THREAD_LISTS = 64
/** Twice the bridge's 60 s beat (THREAD_INVENTORY_BEAT_MS): one late beat loses nothing. A page that holds the lists itself keeps them longer (LISTS_HELD_FRESH_MS). */
export const KEPT_THREAD_LIST_MS = 120_000

export class ThreadLists {
  mainTools?: string
  private readonly kept = new Map<string, { id: string; text: string; at: number; sent: number }>()

  constructor(private readonly clock: Pick<Clock, 'now'>) {}

  /** `id`: the frame's own, by which the Mac later says the list still holds. */
  keep(threadId: string, id: string, text: string, sent = this.clock.now()): void {
    this.kept.delete(threadId) // the newest is last
    this.kept.set(threadId, { id, text, at: this.clock.now(), sent })
    if (this.kept.size > MAX_KEPT_THREAD_LISTS) this.kept.delete(this.kept.keys().next().value as string)
  }

  /** The Mac says the list of frame `id` still holds: it stays kept. Its text and whether an app that holds lists is due one whole, or nothing when that frame is not here. */
  renew(id: string): { text: string; resend: boolean } | undefined {
    for (const [threadId, k] of this.kept)
      if (k.id === id) {
        const resend = this.clock.now() - k.sent >= LISTS_HELD_RESEND_MS
        this.keep(threadId, id, k.text, resend ? this.clock.now() : k.sent)
        return { text: k.text, resend }
      }
    return undefined
  }

  /** A new config from the Mac: a thread that is not in it is deleted, and its list with it. */
  keepOnly(threadIds: ReadonlySet<string>): void {
    for (const id of this.kept.keys()) if (!threadIds.has(id)) this.kept.delete(id)
  }

  clear(): void {
    this.mainTools = undefined
    this.kept.clear()
  }

  texts(): string[] {
    const now = this.clock.now()
    for (const [id, k] of this.kept) if (now - k.at >= KEPT_THREAD_LIST_MS) this.kept.delete(id)
    return [...this.kept.values()].map((k) => k.text)
  }
}
