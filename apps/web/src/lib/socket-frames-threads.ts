// Thread list, agent status, presence, read marks and the agent config the Mac pushes.
// Handlers of the frame switch in socket-dispatch.ts, which dispatches to them. Each reads the closure through ctx.
import { type FrameOf, hostOf, ownValue, THREAD_SESSIONS_FEATURE, type ThreadT } from '@talos-app/protocol'
import { shallow } from 'zustand/shallow'
import { rememberHost } from './hostWords.ts'
import { withSleep } from './lastUsed.ts'
import type { FrameContext } from './socket-frames-context.ts'
import { quietUnread, withoutDeleted } from './unreadUpdate.ts'

export function onStatus(ctx: FrameContext, frame: FrameOf<'status'>): void {
  const { set } = ctx
  set((s) => ({
    statuses: {
      ...s.statuses,
      [frame.thread_id]: {
        thread_id: frame.thread_id,
        state: frame.state,
        ...(frame.label ? { label: frame.label } : {}),
        since: frame.since,
      },
    },
  }))
}

export function onPresence(ctx: FrameContext, frame: FrameOf<'presence'>): void {
  const { set, appliedSync } = ctx
  // the bridge went away: the next one may be an older build, or another Mac, so what was learned about it is dropped
  if (!frame.bridge_online) appliedSync.seen = false
  rememberHost(hostOf(frame.features)) // the words before sign-in and while offline (lib/hostWords.ts)
  set((s) => ({
    // the bridge's features ride every presence (S1.5): dropping them here hid Schedules behind "Update Talos"
    presence: {
      bridge_online: frame.bridge_online,
      ...(frame.legacy_threads ? { legacy_threads: true } : {}),
      last_seen: frame.last_seen,
      queue_depth: frame.queue_depth,
      ...(frame.features
        ? { features: shallow(s.presence?.features, frame.features) ? s.presence.features : frame.features }
        : {}),
      ...(frame.features_at ? { features_at: frame.features_at } : {}),
      ...(frame.superseded ? { superseded: true } : {}),
      ...(frame.new_mac !== undefined ? { new_mac: frame.new_mac } : {}), // a new Mac asks to take over, or did (NewMacAsk)
      ...(frame.main ? { main: frame.main } : {}), // Main's state on the agent's computer: the sign-in banner
      ...(frame.restart_helper ? { restart_helper: true } : {}), // the agent is away, but its Mac can restart it
    },
  }))
}

export function onThreadUpsert(ctx: FrameContext, frame: FrameOf<'thread.upsert'>): void {
  const { set, bumpSeq } = ctx
  const t = frame.thread
  set((s) => {
    const i = s.threads.findIndex((x) => x.id === t.id)
    const threads: ThreadT[] = s.threads.slice()
    if (i >= 0) threads[i] = t
    else threads.push(t)
    threads.sort((a, b) => a.order - b.order)
    return { threads }
  })
  bumpSeq(frame)
}

export function onThreadArchive(ctx: FrameContext, frame: FrameOf<'thread.archive'>): void {
  const { set, bumpSeq } = ctx
  set((s) => ({ threads: s.threads.map((t) => (t.id === frame.thread_id ? { ...t, archived: true } : t)) }))
  bumpSeq(frame)
}

export function onThreadRead(ctx: FrameContext, frame: FrameOf<'thread.read'>): void {
  const { set } = ctx
  // Another device read this thread up to `up_to_seq`. The relay counts the rows above its mark, so a row this device
  // got after that point is still unread: only what is at or below the mark comes off. The relay says how many are left
  // (`count`). An older one does not: then the rows this page saw arrive decide, and a row counted by `ready.unread` and
  // never seen by seq is taken as read. The count never goes up here (the relay may not have heard this device's own
  // read yet, and never answers it), and the mark only rises, as on the relay.
  const seen = ctx.forgetUnreadSeqs(frame.thread_id, frame.up_to_seq)
  const above = frame.count ?? seen
  set((s) => ({
    unread: { ...s.unread, [frame.thread_id]: Math.min(ownValue(s.unread, frame.thread_id) ?? 0, above) },
    ...(s.readUpto
      ? {
          readUpto: {
            ...s.readUpto,
            [frame.thread_id]: Math.max(ownValue(s.readUpto, frame.thread_id) ?? 0, frame.up_to_seq),
          },
        }
      : {}),
  }))
}

export function onThreadUnread(ctx: FrameContext, frame: FrameOf<'thread.unread'>): void {
  const { set } = ctx
  ctx.forgetSentReads(frame.thread_id)
  // The relay's answer to a mark-unread from any device (ours included): the count it holds and the read mark it
  // lowered to. With no mark (no counting row left in its buffer) the old one stands.
  set((s) => ({
    unread: quietUnread({ ...s.unread, [frame.thread_id]: Math.max(1, frame.count ?? 1) }),
    ...(s.readUpto && frame.up_to_seq !== undefined
      ? { readUpto: { ...s.readUpto, [frame.thread_id]: frame.up_to_seq } }
      : {}),
  }))
}

export function onThreadSleep(ctx: FrameContext, frame: FrameOf<'thread.sleep'>): void {
  ctx.set((s) => (s.threadUse ? { threadUse: withSleep(s.threadUse, frame) } : {}))
}

/**
 * Whether the connected bridge answers a save by naming it (`config.sync{applied}`). Known before its first answer from its
 * features: every bridge that lists `thread-sessions/1` sends `applied`, which came first (docs/PROTOCOL.md, "Config patches").
 * A bridge from between the two is known once one of its syncs carried `applied`.
 */
function namesSaves({ store, appliedSync }: FrameContext): boolean {
  return appliedSync.seen || store.getState().presence.features?.includes(THREAD_SESSIONS_FEATURE) === true
}

export function onConfigSync(ctx: FrameContext, frame: FrameOf<'config.sync'>, isCatchup = false): void {
  const { set, bumpSeq, settleConfig, configWaiters, appliedSync, listed, store } = ctx
  const before = store.getState().threads
  const current = listed.threads
  if (isCatchup && current) {
    // A replayed sync is history: `ready` (or a live sync since) already brought the relay's config as it is now. The two are not
    // compared by `rev`, which goes back when the Mac's config.json is restored: the higher one can be the old one. The list
    // is put back, because it holds every thread frame stored before this sync; those after it are replayed on top.
    set(() => ({ threads: current }))
  } else {
    if (!isCatchup) listed.threads = frame.config.threads
    set((s) => {
      // A replayed config can be older than the counts `ready` just gave, which leave deleted threads out already.
      const unread = isCatchup ? s.unread : withoutDeleted(s.unread, frame.config)
      return { config: frame.config, threads: frame.config.threads, ...(unread !== s.unread ? { unread } : {}) }
    })
  }
  // A thread was deleted: a failed message waiting there for a tap is told elsewhere (the flush says so, socket-outbox-flush.ts).
  const now = store.getState().threads
  if (before.some((x) => !now.some((y) => y.id === x.id))) void ctx.flushOutbox()
  bumpSeq(frame)
  if (frame.applied) {
    appliedSync.seen = true
    settleConfig(frame.applied)
  } else if (!namesSaves(ctx)) {
    // a bridge from before `applied`: any newer config is taken as ours (the old behaviour). From a bridge that names saves, a sync without it (an agent card, a poll,
    // the conflict path) says nothing about a save in flight: the save waits for its own `applied`, its own error, or the timeout.
    for (const [id, w] of configWaiters) if (frame.rev > w.baseRev) settleConfig(id)
  }
}
