// Shared items, problem reports and webhook events.
// Handlers of the Inbound class (inbound.ts), which forwards to them. Dispatch and the first trust checks are in inbound.ts;
// some handlers here run their own seen-id, age or card-state checks, so read both when auditing trust.
import { SHARE_THREAD } from '@talos-app/protocol'
import { type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from './context.ts'
import { keepDigestEvents } from './digest-copies.ts'
import type { Inbound } from './inbound.ts'
import type { Item, Of } from './inbound-shared.ts'
import { noticeRef } from './main-wake/wiring.ts'
import { hookDigestNotification, hookEventNotification, shareItemNotification } from './notify.ts'
import { fileShare } from './share/inbox-file.ts'
import { saveReplyRecord } from './slack-reply-records.ts'

/**
 * A connected app stopped working (the relay's `system:poll_paused`, hooks/poller.ts): Talos's own notice, so it goes where the owner
 * reads. The mark is the relay's: every integration puts its own name before a key an outside sender chose. Told once per event.
 */
async function tellPaused(ctx: BridgeContext, e: Of<'hook.event'>['event']): Promise<void> {
  const told = `poll_paused_told:${e.id}`
  if (!e.dedup_key.startsWith('system:poll_paused:') || ctx.store.kvGet(told)) return
  await postSystemNotice(ctx, `${e.summary} It is in Settings, under Integrations.`, {
    thread: noticeRef(ctx),
    agentText: `(Talos told the owner: ${e.title}.)`, // the summary holds what the other side answered
    onQueued: () => ctx.store.kvSet(told, '1'),
  })
}

export const eventsFrames = {
  /**
   * A Shortcut share (docs/V2-FEATURES.md V4.3): stored in history.sqlite (so it is searchable after the relay buffer
   * ages out), FILED by the bridge into the shared inbox (zero taps, no agent judgment; review note A), then notified
   * as `trust=external`. A replay under a new frame id is consumed without a second notification or a second filing.
   */
  async onShareItem(this: Inbound, it: Item, f: Of<'share.item'>) {
    const { ctx } = this
    const m = f.message
    if (this.isSeen(m.id)) return this.done(it)
    if (m.thread_id !== SHARE_THREAD || m.via !== 'share' || m.author !== 'owner')
      return this.reject(it, 'bad_frame', 'a share must be an owner row in inbox via share', [m.id])
    // A share is not signed, and history rows are replaced by id: one that names a row the Mac already has (an agent's reply,
    // a notice, a card row, the owner's signed words) would overwrite it. A share only ever adds a row, or lands again on its
    // own (the same share delivered twice around a restart).
    const had = ctx.store.getMessage(m.id)
    if (had && (had.via !== 'share' || had.thread_id !== SHARE_THREAD))
      return this.reject(it, 'bad_frame', 'a share cannot reuse a message id')
    const pendingKey = `share-filing:${m.id}`
    const notifiedId = `share-notified:${m.id}`
    const saved = ctx.store.kvGet(pendingKey)
    if (saved) {
      const pending = JSON.parse(saved) as { shareId: string; label: string; files: string[] }
      if (pending.shareId !== f.share_id) return this.reject(it, 'bad_frame', 'a share cannot reuse a message id')
      if (this.isSeen(notifiedId) && had) {
        if (!fileShare(ctx, { ...pending, message: had })) {
          this.inflight.delete(it.frame.id)
          this.reAsk.ask([it])
          return
        }
        this.done(it, [m.id])
        ctx.store.kvDelete(pendingKey)
        return
      }
    }
    const thread = ctx.config.thread(SHARE_THREAD) ? threadRef(ctx, SHARE_THREAD) : defaultThreadRef(ctx)
    const fetched = await this.fetchAttachments(m.attachments, thread.id, 'token')
    const { files } = fetched
    // The dropped-file note names the file, and that name is the sender's text: say only how many, never the name, so
    // nothing the sender chose sits outside the wrapper (V4.7).
    const dropped = fetched.notes.length
    const notes = dropped
      ? [
          `(${dropped === 1 ? 'a shared file' : `${dropped} shared files`} could not be fetched or verified and was dropped)`,
        ]
      : []
    this.record({ ...m, ...(this.seq(it) !== undefined ? { seq: this.seq(it) as number } : {}) })
    const filing = { shareId: f.share_id, label: f.token_label, files: files.map((x) => x.path) }
    const filedPath = fileShare(ctx, { ...filing, message: m })
    if (!filedPath) ctx.store.kvSet(pendingKey, JSON.stringify(filing))
    await ctx.emit(
      shareItemNotification({ thread, main: ctx.config.config.default_thread, frame: f, files, notes, filedPath }),
    )
    if (!filedPath) {
      // Keep the frame available for replay. Only the notification has finished.
      this.noteHandedOver([notifiedId])
      this.isSeen(notifiedId)
      this.inflight.delete(it.frame.id)
      this.reAsk.ask([it]) // filing did not work: ask again after a pause, as for any failed hand-over
      return
    }
    this.noteHandedOver([it.frame.id, m.id])
    this.done(it, [m.id])
    if (saved) ctx.store.kvDelete(pendingKey)
  },

  /**
   * A problem report (docs/ERRORS.md): filed under `problems/open/`, answered `consumed` only once it is on disk. A write
   * that fails is not consumed, so the relay sends it again; nothing is lost and nothing is announced as filed. The report itself
   * is never an instruction. An owner's own report wakes Main through the wake piece (problems/service.ts `wakeFor`); no other does.
   */
  async onProblemItem(this: Inbound, it: Item, f: Of<'problem.item'>) {
    const { ctx } = this
    if (!ctx.problems) return this.reject(it, 'bad_frame', 'this process does not file problem reports')
    if ((await ctx.problems.onItem(f.problem)) === 'done') return this.done(it)
    // Not filed: forget that it is being handled, so the relay's resend gets a fresh try. No `consumed`, no seen mark.
    this.inflight.delete(it.frame.id)
  },

  async onHookEvent(this: Inbound, it: Item, f: Of<'hook.event'>) {
    const { ctx } = this
    const thread = ctx.config.thread(f.event.thread) ? threadRef(ctx, f.event.thread) : defaultThreadRef(ctx)
    // a Slack bot event can be answered (#1812): its record is written BEFORE the agent hears of it, so a fast reply never finds it missing.
    // The thread is the one the event resolved to here, not the one the relay named. A record that cannot be kept loses only the reply.
    try {
      saveReplyRecord(ctx.store, ctx.clock.now(), f.event, thread.id)
    } catch (e) {
      ctx.log.warn('slack reply record not kept', { error: (e as Error).message })
    }
    await ctx.emit(
      hookEventNotification({ thread, main: ctx.config.config.default_thread, event: f.event, delivery: f.delivery }),
    )
    await tellPaused(ctx, f.event)
    this.noteHandedOver([it.frame.id])
    this.done(it)
  },

  async onHookDigest(this: Inbound, it: Item, f: Of<'hook.digest'>) {
    const { ctx } = this
    const thread = ctx.config.thread('inbox') ? threadRef(ctx, 'inbox') : defaultThreadRef(ctx)
    // keep each listed event first: the relay deletes a work passthrough row once this digest is acked, and the line offers its id
    let kept: Set<string> | undefined
    try {
      kept = keepDigestEvents(ctx.store, ctx.clock.now(), f.events)
    } catch {
      kept = new Set()
    }
    await ctx.emit(hookDigestNotification({ thread, main: ctx.config.config.default_thread, frame: f, kept }))
    for (const e of f.events) await tellPaused(ctx, e)
    this.noteHandedOver([it.frame.id])
    this.done(it)
  },
}
