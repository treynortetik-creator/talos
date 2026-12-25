// Settings patches from the app.
// Handlers of the Inbound class (inbound.ts), which forwards to them. Dispatch and the first trust checks are in inbound.ts;
// some handlers here run their own seen-id, age or card-state checks, so read both when auditing trust.
import { defaultThreadRef } from './context.ts'
import { emitConfigEvents, emitFolderEvents } from './events.ts'
import { configSyncFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import type { Item, Of } from './inbound-shared.ts'
import { systemNotification } from './notify.ts'
import { recordOwnerFolders } from './supervisor/owner-folders.ts'
import { describeDefaultChange, describeThreadChanges } from './thread-changes.ts'
import { forgetThreads, removedThreadIds } from './thread-forget.ts'
import { isLateNewThread, noteAutoNames } from './thread-namer.ts'
import { keptInboxThreadIds, removeGoneInboxes } from './worker/inbox.ts'

export const configFrames = {
  async onConfigPatch(this: Inbound, it: Item, f: Of<'config.patch'>) {
    const { ctx } = this
    // the allowlist walks the RAW patch (what the owner signed); a zod copy could have dropped or moved keys
    const rawPatch = it.raw.patch
    if (typeof rawPatch !== 'object' || rawPatch === null || Array.isArray(rawPatch))
      return this.reject(it, 'bad_frame', 'patch must be an object')
    const before = ctx.config.config
    // a thread with a card still waiting for the owner is not deleted: the card would stay on the devices with nobody to answer it
    const left = new Set(
      Array.isArray((rawPatch as { threads?: unknown }).threads)
        ? (rawPatch as { threads: unknown[] }).threads.map((t) => (t as { id?: unknown } | null)?.id)
        : before.threads.map((t) => t.id),
    )
    const waiting = ctx.ledger.list('pending')
    for (const t of before.threads) {
      if (left.has(t.id)) continue
      if (waiting.some((c) => c.thread_id === t.id))
        return this.reject(
          it,
          'bad_frame',
          `can't delete thread "${t.id}": it has cards waiting. Answer or dismiss its waiting cards first`,
        )
    }
    // the person was told long ago that the thread was not made: it must not turn up empty now
    if (isLateNewThread(before.threads, (rawPatch as { threads?: unknown }).threads, f.ts, ctx.clock.now()))
      return this.reject(it, 'mac_offline', 'Your Mac was away for too long. Send your message again.')
    const r = ctx.config.applyPatch(f.base_rev, rawPatch as Record<string, unknown>, ctx.clock.now())
    if (!r.ok) {
      ctx.log.warn('config.patch rejected', { code: r.code })
      this.reject(it, r.code, r.message)
      // a stale base_rev means the app is behind: send the current config so it refreshes before retrying. After the refusal,
      // never before: a newer config.sync that names no patch settles an app's waiting save as done (socket-frames-threads).
      if (r.code === 'config_conflict') this.fire(configSyncFrame(ctx.clock.now(), ctx.config.config))
      return
    }
    this.fire(configSyncFrame(ctx.clock.now(), r.config, f.id))
    ctx.config.markSynced(r.config)
    ctx.nyxRead?.configChanged() // a saved Nyx address is listed as nyx-read/1 from the next hello
    // the folders this signed patch set are the owner's choice: the supervisor pre-accepts folder trust for those and no others
    try {
      recordOwnerFolders(ctx.paths.home, before.threads, r.config.threads, (rawPatch as { threads?: unknown }).threads)
    } catch (e) {
      ctx.log.warn('owner-folders.json not written: folder trust will ask on the phone', { why: (e as Error).message })
    }
    noteAutoNames(ctx, before.threads, r.config.threads, (rawPatch as { threads?: unknown }).threads)
    ctx.permission.reconcile()
    ctx.log.info('config patched', { rev: r.config.rev })
    emitFolderEvents(ctx.log, before.threads, r.config.threads)
    emitConfigEvents(ctx.log, before, r.config, 'owner')
    // a thread removed from the config keeps no copies of the owner's files (an archived one keeps them)
    removeGoneInboxes(ctx.paths.inbox, keptInboxThreadIds(r.config))
    // a thread the owner deleted (an archived one the patch left out; the config refused any other) loses its stored history too
    const gone = removedThreadIds(before.threads, r.config.threads)
    if (gone.length) {
      for (const l of forgetThreads(ctx.paths.home, ctx.store, gone))
        ctx.log.warn('deleted thread: something was left behind', l)
      ctx.log.info('threads deleted', { count: gone.length })
    }
    // Thread edits change where the agent should post (docs/THREADS.md): tell it once, after the write.
    const told = [
      describeThreadChanges(before.threads, r.config.threads),
      describeDefaultChange(before.default_thread, r.config.default_thread, r.config.threads),
    ].filter((x): x is string => x !== null)
    if (told.length)
      await ctx
        .emit(
          systemNotification({
            thread: defaultThreadRef(ctx),
            text: told.join('\n'),
            ts: new Date(ctx.clock.now()).toISOString(),
            id: `threads-${r.config.rev}`,
          }),
        )
        .catch(() => {})
    this.done(it)
  },
}
