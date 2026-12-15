// The last `session.thread_inventory` frame the Mac sent for each thread, kept in memory only, so an app that connects after the Mac sent it
// is handed it right after its own `ready` (an app that listed SESSION_THREAD_COMMANDS_FEATURE only). Never stored on disk, never durable or
// acked by seq; dropped when the Mac's socket closes (its next hello sends the lists again). Bounded: one text per thread, at most MAX_KEPT
// threads (the oldest goes), each already under the frame cap the relay holds every frame to.
export const MAX_KEPT_THREAD_LISTS = 64

export class ThreadLists {
  private readonly kept = new Map<string, string>()

  keep(threadId: string, text: string): void {
    this.kept.delete(threadId) // the newest is last
    this.kept.set(threadId, text)
    if (this.kept.size > MAX_KEPT_THREAD_LISTS) this.kept.delete(this.kept.keys().next().value as string)
  }

  clear(): void {
    this.kept.clear()
  }

  texts(): string[] {
    return [...this.kept.values()]
  }
}
