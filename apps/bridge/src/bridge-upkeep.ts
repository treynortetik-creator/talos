// Moved out of bridge.ts unchanged (size budget): the bridge's retention pass, the status fields the update queues read, and
// the wrapper on every agent notification.
import { join } from 'node:path'
import { drivingActive, sanitizeExternal } from '@talos-app/protocol'
import { pruneAttachmentRetries } from './attachment-retry.ts'
import { chatPruneDays, copyKeepMs, takeEnvChatDays } from './chat-keep.ts'
import type { BridgePaths } from './config.ts'
import type { BridgeContext } from './context.ts'
import { pruneDigestCopies } from './digest-copies.ts'
import { editKey, pendingEdits, pruneDocumentHistory } from './files/edit.ts'
import type { Logger } from './log.ts'
import { type Notification, withDrivingMeta } from './notify.ts'
import { onOwnServer, ownServerLeft } from './own-server-files.ts'
import { governorState } from './router/governor.ts'
import { noteOutsideText } from './trust.ts'
import { pruneTtsFiles } from './tts.ts'
import { adoptLegacyInboxes, keptInboxThreadIds, pruneInboxes, removeGoneInboxes } from './worker/inbox.ts'
import type { WorkerStore } from './worker/store.ts'

/** Retention: old history rows, the log, and TTS audio and upload copies past their time (chat-keep.ts). Cheap, so it runs at start and every few hours. */
export function pruneAll(
  ctx: BridgeContext,
  paths: BridgePaths,
  routerStore: WorkerStore | undefined,
  now: number,
  log: Logger,
): void {
  pruneDigestCopies(ctx.store, now, log)
  takeEnvChatDays(ctx)
  if (ownServerLeft(ctx.env.home) !== undefined)
    void import('./own-server.ts')
      .then((m) => m.dropOldOwnServer(ctx.env, now))
      .catch((e) => log.warn('the old copy of the own server was not removed', { error: (e as Error).message }))
  if (onOwnServer(ctx.env))
    void import('./own-server.ts')
      .then((m) => m.trimOwnServerLog(join(ctx.env.userHome, 'Library/Logs/Talos')))
      .catch((e) => log.warn('the log of the own server was not trimmed', { error: (e as Error).message }))
  try {
    ctx.store.pruneSeen(now)
    pruneAttachmentRetries(ctx, now)
    routerStore?.prune(now)
    ctx.peers?.ledger.prune(now) // settled peer outbox rows and records past the 30-day window
    // folders an earlier build made carry no marker: mark them once, and only in the default root (never a shared one)
    adoptLegacyInboxes(paths.inbox, join(ctx.env.userHome, '.talos-inbox'))
    // after the routes: a copy goes once no route names it (when that cannot be read, this throws and no copy is removed)
    pruneInboxes(paths.inbox, now, undefined, routerStore?.routedFiles())
    removeGoneInboxes(paths.inbox, keptInboxThreadIds(ctx.config.config))
    const n = ctx.store.pruneOld(now, { historyDays: chatPruneDays(ctx, now) })
    const files = pruneTtsFiles(paths.media, now, copyKeepMs(ctx, now))
    if (n.messages || n.cards || files) log.info('pruned', { ...n, tts_files: files })
    pruneDocumentHistory(paths.home, now)
  } catch (e) {
    log.warn('prune failed', { error: (e as Error).message })
  }
}

/**
 * Every notification the agent gets: outside text in a thread cancels the owner's earlier ask there (trust.ts ownerAskedIn),
 * and driving mode stamps owner-trust notes so they say the owner is listening.
 */
export const toAgent =
  (
    d: Parameters<typeof noteOutsideText>[0],
    config: { readonly config: Parameters<typeof drivingActive>[0] },
    send: (n: Notification) => Promise<void>,
  ) =>
  (n: Notification): Promise<void> => {
    noteOutsideText(d, n)
    const next = withDrivingMeta(n, drivingActive(config.config, d.clock.now()))
    const key = n.meta.thread_id && editKey(n.meta.thread_id)
    if (!key) return send(next)
    const { raw, paths } = pendingEdits(d.store, key)
    if (!raw) return send(next)
    // Paths are quoted data. Only the notification changes, never the chat history.
    const lines = paths.map(
      (path) =>
        'The owner edited this file: ' +
        JSON.stringify(sanitizeExternal(path, 4096).replace(/[\p{Cc}\u2028\u2029]/gu, ' ')),
    )
    return send({ ...next, content: [next.content, ...lines].join('\n') }).then(() => {
      try {
        if (d.store.kvGet(key) === raw) d.store.kvDelete(key)
      } catch {
        // The turn was handed over. Never repeat it for a missed cleanup.
      }
    })
  }

/**
 * The status.json fields the update queues read: the governor (the Linux restart-on-update queue holds unless it is ok, off or unknown) and
 * the owner's newest message time (the Mac app's updater postpones on a change). The Mac also reads whether work is pending.
 */
export function queueSignals(ctx: BridgeContext): {
  governor: ReturnType<typeof governorState>
  last_owner_at: string | null
  work_pending: boolean
} {
  const jobs = ctx.schedules
  const snap = jobs?.lastGood
  // A failed refresh leaves the last good snapshot in place. A running job normally refreshes every 30 seconds.
  const running =
    jobs &&
    (jobs.hbRunning.size > 0 ||
      Object.values(jobs.sidecar.all.inflight ?? {}).some((r) => r && !r.closed && r.instance === jobs.deps.instance) ||
      (snap && ctx.clock.now() - Date.parse(snap.as_of) < 120_000 && snap.schedules.some((s) => s.today === 'running')))
  return {
    governor: governorState(ctx),
    last_owner_at: ctx.store.kvGet('last_owner_ts') ?? null,
    work_pending: !!running || !!ctx.waiting?.hasDelivery(),
  }
}
