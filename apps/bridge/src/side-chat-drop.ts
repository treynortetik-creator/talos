// Side chats the owner marked `drops` (docs/THREADS.md "Side chat"): one that has had no message for a day is removed the way a thread
// the owner deleted is (config, `deleted_threads`, history, the relay and every device), with no archive in between. Only the owner's
// app sets the mark. A look runs about every 15 minutes, and only while the relay link is up for a few minutes (a message the owner
// sent while the Mac was away must arrive before anything is judged). When anything is unclear the chat stays for the next look.
import { SIDE_CHAT_DROP_MS, type ThreadT } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { HISTORY_RESET_KEY } from './history-recover.ts'
import { waitingForMain } from './main-inbound.ts'
import { workerActivity, worksBeside } from './session-activity.ts'
import { threadLane } from './session-lane.ts'
import { StepJobStore } from './step-jobs/store.ts'
import { forgetThreads } from './thread-forget.ts'
import { WakeMeStore } from './wake-me/store.ts'
import { WorkersReader } from './worker/files.ts'
import { keptInboxThreadIds, removeGoneInboxes } from './worker/inbox.ts'
import { WorkerStore } from './worker/store.ts'

export const DROP_LOOK_MS = 15 * 60_000
/** How long the relay link must have been up before the first look: what the owner sent meanwhile has arrived by then. */
export const DROP_SETTLE_MS = 3 * 60_000

/**
 * The marked side chats due to go. `newest`: the time of the newest message of the owner or the agent in the Mac's own history
 * (undefined: none). `held`: something still depends on it. A time that can't be read, or lies ahead of now (a clock that jumped), keeps it.
 */
export function dueSideChats(o: {
  threads: readonly Pick<ThreadT, 'id' | 'drops' | 'parent_id' | 'archived' | 'kind' | 'created_at'>[]
  defaultThread: string
  now: number
  newest(id: string): number | undefined
  held(id: string): boolean
}): string[] {
  return o.threads
    .filter((t) => {
      if (t.drops !== true || !t.parent_id || t.archived || t.kind === 'system' || t.id === o.defaultThread)
        return false
      const made = Date.parse(t.created_at)
      const last = o.newest(t.id)
      if (!Number.isFinite(made) || made > o.now || (last !== undefined && !(last <= o.now))) return false
      // a day since the newest message, and a day since it was made
      if (o.now - Math.max(made, last ?? made) <= SIDE_CHAT_DROP_MS || o.now - made <= SIDE_CHAT_DROP_MS) return false
      return !o.held(t.id)
    })
    .map((t) => t.id)
}

/** A card, a message of the owner's still on its way, or a reminder ("remind me on Friday", lost with the thread) waits for the thread. */
export function waitsFor(ctx: BridgeContext, id: string): boolean {
  try {
    return (
      ctx.ledger.list('pending').some((c) => c.thread_id === id) ||
      new WorkerStore(ctx.store.db).unclaimed(id).length > 0 ||
      waitingForMain(ctx.store.db).some((r) => r.notification.meta.thread_id === id) ||
      new WakeMeStore(ctx.store.db).open(threadLane(id)).length > 0
    )
  } catch {
    return true
  }
}

/** Whether a session is working (also beside its turns) or unclear, or something waits for the thread. */
function held(ctx: BridgeContext, id: string): boolean {
  try {
    if (workerActivity(ctx, id).state !== 'idle' || waitsFor(ctx, id)) return true
    return worksBeside(ctx.paths.home, id, new WorkersReader(ctx.paths.home).read()?.threads[id])
  } catch {
    return true
  }
}

/** The newest message of the owner or the agent, or step of an open plan, in a thread: NaN when a time can't be read. */
function newestMessage(ctx: BridgeContext, id: string): number | undefined {
  const row = ctx.store.db
    .query(
      "SELECT created_at FROM messages WHERE thread_id = ? AND author IN ('owner','agent') ORDER BY created_at DESC LIMIT 1",
    )
    .get(id) as { created_at: string } | null
  // a step of a plan that isn't finished counts like a message
  const step = new StepJobStore(ctx.store.db, ctx.log).open(id)?.changed_at
  if (!row) return step
  return step === undefined ? Date.parse(row.created_at) : Math.max(Date.parse(row.created_at), step)
}

/** The newer of the newest message and the moment the history was begun anew (a damaged one): that gap is no proof of a quiet chat. */
function activityAt(ctx: BridgeContext, id: string): number | undefined {
  const m = newestMessage(ctx, id)
  const r = Date.parse(ctx.store.kvGet(HISTORY_RESET_KEY) ?? '')
  return !Number.isFinite(r) ? m : m === undefined ? r : Math.max(m, r)
}

/** A poll is a few seconds apart; a longer gap (the Mac slept) means the link may be dead though it still reads as up. */
const SLEPT_MS = 60_000

export class SideChatDrops {
  private up: number | undefined
  private last = 0
  private called: number | undefined
  constructor(
    private readonly ctx: BridgeContext,
    private readonly warn: (msg: string, extra?: Record<string, unknown>) => void,
    /** For tests: what holds a thread. */
    private readonly isHeld: (id: string) => boolean = (id) => held(ctx, id),
  ) {}

  /** Called on every poll; does something about every 15 minutes. Returns the ids it removed. Never throws. */
  look(connected: boolean, now: number = this.ctx.clock.now()): string[] {
    const { ctx } = this
    const gap = this.called === undefined ? 0 : now - this.called
    this.called = now
    if (!connected || gap > SLEPT_MS || gap < 0) {
      this.up = undefined
      if (!connected) return []
    }
    this.up ??= now
    if (now - this.up < DROP_SETTLE_MS || (now >= this.last && now - this.last < DROP_LOOK_MS)) return []
    this.last = now
    try {
      const { threads, default_thread } = ctx.config.config
      const due = dueSideChats({
        threads,
        defaultThread: default_thread,
        now,
        newest: (id) => activityAt(ctx, id),
        held: this.isHeld,
      })
      const gone = due.length ? ctx.config.dropThreads(due) : []
      if (!gone.length) return []
      // the thread's session is no longer wanted by the config, so the supervisor stops it (as for an archived one)
      for (const l of forgetThreads(ctx.paths.home, ctx.store, gone))
        this.warn('dropped side chat: something was left behind', l)
      removeGoneInboxes(ctx.paths.inbox, keptInboxThreadIds(ctx.config.config))
      ctx.permission.reconcile()
      this.warn('side chats dropped', { count: gone.length })
      return gone
    } catch (e) {
      this.warn('side chats not dropped', { why: (e as Error).message })
      return []
    }
  }
}
