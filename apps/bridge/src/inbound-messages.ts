// Owner messages, one at a time and as a backlog after the Mac was offline.
// Handlers of the Inbound class (inbound.ts), which forwards to them. Dispatch and the first trust checks are in inbound.ts;
// some handlers here run their own seen-id, age or card-state checks, so read both when auditing trust.
import {
  type AttachmentRefT,
  isProjectOffer,
  isStartQuestion,
  leadThreadFor,
  type MessageT,
  START_PROJECT,
} from '@talos-app/protocol'
import { noteSpoken } from './always-allow.ts'
import { askAgainNotes } from './ask-again.ts'
import { type AttachmentSource, attachmentDropNote } from './attachment-retry.ts'
import { clockMeta, localTime } from './clock-meta.ts'
import { agentReads, type BridgeContext, defaultThreadRef, threadRef } from './context.ts'
import { receiptFrame } from './frames-out.ts'
import type { Inbound } from './inbound.ts'
import { BACKLOG_PART_BYTES, backlogRowBytes, type Item, type Of, oneLine } from './inbound-shared.ts'
import { type BacklogItem, backlogNotification, shownName, textNotification, wrapShared } from './notify.ts'
import { noteSpokenBacklog } from './peer/taint.ts'
import { warmThread } from './router/warm.ts'
import { threadLinks } from './thread-links.ts'
import { improveThreadName } from './thread-namer.ts'
import { noteSharedPage } from './trust.ts'

/**
 * The owner's last message time ("what did I miss" counts from it). Sessions deliver side by side (inbound-lanes.ts), so
 * an older message can be delivered after a newer one: the time only moves forward.
 */
export function bumpLastOwnerTs(ctx: BridgeContext, ts: string): void {
  const prev = ctx.store.kvGet('last_owner_ts')
  if (prev === undefined || !(Date.parse(prev) > Date.parse(ts))) {
    ctx.store.kvSet('last_owner_ts', ts)
    ctx.seen.onChange?.()
  }
}

/**
 * Which device the owner's latest message came from (kv `last_owner_device`, `{device_id, at}`), and when the BRIDGE received the
 * frame: `at` is `Item.receivedAt`, stamped when the frame came off the transport (never the phone's clock, and never the time its
 * turn in a busy lane came, so outside text that landed in between still counts as after his words). It moves forward in receive
 * order (`at` is the earlier of that and the relay's own received_at, when it has one). Called once per message the bridge has not seen (a resent client_msg_id never moves it), from onMessage and the
 * backlog. `devices revoke` from the agent reads the device so it never locks him out, and the agent checks read `at` as "when he
 * last spoke" (agent-cli.ts). Only his own typed words count: a page shared without any is not him speaking (it is noted as outside
 * text, and so is one with words, just before them), and nothing from a peer, a hook or the agent comes through here.
 */
export function noteOwnerDevice(ctx: Pick<BridgeContext, 'store' | 'clock'>, it: Item): void {
  if (!it.owner?.ok) return
  const f = it.frame as Of<'message'>
  // A transcript is not the owner typing, and never stands for a tap (always-allow.ts).
  if (f.handsfree) {
    noteSpoken(ctx, f.thread_id, f.client_msg_id)
    return
  }
  // The relay's own receive time is unsigned, but taking the earlier of the two can only make the checks stricter: a message the relay
  // held while outside text arrived here still counts as spoken before it.
  const relayAt = Date.parse((it.raw.relay as { received_at?: unknown } | undefined)?.received_at as string)
  const at = Number.isFinite(relayAt) ? Math.min(it.receivedAt, relayAt) : it.receivedAt
  if (f.share_content !== undefined) {
    const typed = f.text.trim() !== ''
    noteSharedPage(ctx, f.thread_id, { typed, sentAt: Date.parse(f.ts), gotAt: at })
    if (!typed) return
  }
  try {
    const prev = JSON.parse(ctx.store.kvGet('last_owner_device') ?? 'null') as { at?: number } | null
    if (typeof prev?.at === 'number' && prev.at > at) return // an earlier arrival processed later: keep the later receive
    ctx.store.kvSet('last_owner_device', JSON.stringify({ device_id: it.owner.deviceId, at }))
  } catch {
    // a store that refuses the write: the revoke check then has no record and refuses
  }
  // and per thread, for a thread session's own dating (agent-quiet.ts ownerWordsInThread)
  try {
    const thread = (it.frame as { thread_id?: unknown }).thread_id
    if (typeof thread === 'string') {
      const key = `last_owner_at:${thread}`
      const was = Number(ctx.store.kvGet(key))
      if (!(Number.isFinite(was) && was > at)) ctx.store.kvSet(key, String(at))
    }
  } catch {
    // a store that refuses the write: the revoke check then has no record and refuses
  }
}

/**
 * "Start a project" on Talos's own button: the app opens the form for it by itself, so the agent gets no turn and asks nothing beside it.
 * It hears of the tap with the owner's next message. Without a server there is no form, and the agent takes it from there.
 */
function openedProjectForm(ctx: BridgeContext, f: Of<'message'>): boolean {
  if (!ctx.env.relayUrl || f.text !== START_PROJECT || !f.reply_to) return false
  const asked = ctx.store.getMessage(f.reply_to)
  if (!asked || asked.thread_id !== f.thread_id || !(isStartQuestion(asked) || isProjectOffer(asked))) return false
  ctx.store.kvSet(
    `agent_later:${f.client_msg_id}`,
    `The owner tapped "${START_PROJECT}" and the app opened its form for it. That needs no answer here.`,
  )
  bumpLastOwnerTs(ctx, f.ts)
  ctx.transport.sendEphemeral(receiptFrame(ctx.clock.now(), f.client_msg_id, 'seen'))
  return true
}

// Each download reserves its signed size. Limit extra downloads so each message can still make progress.
const PARALLEL_DOWNLOAD_BYTES = 16 * 1024 * 1024

export const messagesFrames = {
  async fetchAttachments(this: Inbound, refs: AttachmentRefT[], threadId?: string, source: AttachmentSource = 'owner') {
    const files: Array<{ path: string; mime: string; name: string }> = []
    const notes: string[] = []
    const { downloads } = this
    const pending = []
    let own = 0
    for (const ref of refs) {
      const size = Math.max(0, ref.size)
      while (
        downloads.has(ref.media_id) ||
        (own > 0 && (downloads.size >= 3 || this.downloadBytes + size > PARALLEL_DOWNLOAD_BYTES))
      )
        await Promise.race(downloads.values())
      own++
      this.downloadBytes += size
      const task = this.ctx.media
        .download(ref)
        .then(
          ({ path, mime }) => ({ file: { path, mime, name: ref.name } }),
          (error: unknown) => ({ ref, error }),
        )
        .finally(() => {
          own--
          downloads.delete(ref.media_id)
          this.downloadBytes -= size
        })
      downloads.set(ref.media_id, task)
      pending.push(task)
    }
    for (const result of await Promise.all(pending)) {
      if ('file' in result) files.push(result.file)
      else notes.push(attachmentDropNote(this.ctx, result.ref, result.error, threadId, source))
    }
    return { files, notes }
  },

  record(this: Inbound, m: Omit<MessageT, 'format' | 'via'> & Partial<Pick<MessageT, 'format' | 'via'>>) {
    this.ctx.store.addMessage({ format: 'plain', via: 'app', ...m } as MessageT)
  },

  seq(this: Inbound, it: Item): number | undefined {
    return (it.raw.relay as { seq?: number } | undefined)?.seq
  },

  /** What a message carries besides its text: downloaded files, and the outcome of an attached memory note. */
  async messageExtras(this: Inbound, f: Of<'message'>) {
    const { files, notes } = await this.fetchAttachments(f.attachments, f.thread_id, f.share_content ? 'page' : 'owner')
    // [Ask {agent}] on a memory note: re-checked here; a ref no longer allowed is dropped
    let refMeta: Record<string, string> = {}
    if (f.refs?.length) {
      const m = this.ctx.memory
      if (m?.available && m.enabled()) {
        const r = m.checkRefs(f.refs)
        refMeta = r.meta
        notes.push(...r.notes)
      } else notes.push("(A note was attached, but the memory browser is off, so it wasn't shared.)")
    }
    if (f.handsfree) {
      notes.push(
        'Spoken conversation. Answer briefly. Speech never approves anything. For money, deletion, passwords, settings or sending to people, show a card and wait for a tap.',
      )
      this.ctx.handsfree?.asked(f)
    }
    const links = threadLinks(this.ctx, f)
    notes.push(...links.notes, ...askAgainNotes(this.ctx, f))
    return { files, notes, refMeta: { ...refMeta, ...links.meta } }
  },

  /** The history row for an owner message: everything the frame carried, whichever path delivers it. */
  messageRow(this: Inbound, it: Item, f: Of<'message'>) {
    return {
      id: f.client_msg_id,
      ...(f.handsfree ? { via: 'voice' as const } : {}),
      thread_id: f.thread_id,
      ...(this.seq(it) !== undefined ? { seq: this.seq(it) as number } : {}),
      author: 'owner' as const,
      kind: f.attachments.length ? ('file' as const) : ('text' as const),
      text: f.text,
      ...(f.reply_to ? { reply_to: f.reply_to } : {}),
      attachments: f.attachments,
      ...(f.refs?.length ? { refs: f.refs } : {}),
      ...(f.share_content ? { share_content: f.share_content } : {}),
      created_at: f.ts,
    }
  },

  async onMessage(this: Inbound, it: Item, f: Of<'message'>) {
    const { ctx } = this
    it.message = f // before anything that can fail: a failure is counted against this message (inbound-give-up.ts)
    if (this.isSeen(f.client_msg_id)) return this.done(it) // a replay under a new frame id: consumed, not notified twice
    if (!ctx.config.thread(f.thread_id))
      return this.reject(it, 'bad_frame', `unknown thread ${f.thread_id}`, [f.client_msg_id])
    noteOwnerDevice(ctx, it) // not seen before, and for a thread that exists
    const thread = threadRef(ctx, f.thread_id)
    if (f.intent === 'run' || f.run_where !== undefined) return this.onRun(it, f, thread)
    // its files are fetched first: a sleeping thread's session starts meanwhile, as when the owner types (sdk-thread/warm.ts)
    if (f.attachments.length > 0) warmThread(ctx, leadThreadFor(ctx.config.config, f.thread_id) ?? f.thread_id)
    const { files, notes, refMeta } = await this.messageExtras(f)
    const prev = ctx.store.kvGet('last_owner_ts')
    const replyTo = this.replyContext(f)
    this.record(this.messageRow(it, f))
    if (openedProjectForm(ctx, f)) return this.done(it, [f.client_msg_id])
    improveThreadName(ctx, f.thread_id, f.text)
    // An earlier message of this thread failed and is still to come: wait behind it for a limited time (inbound-reask.ts). Not seen and
    // not consumed, so the relay still holds it. A Run never waits: it is judged on its own age (onRun), and what waited before it
    // goes first (Inbound.releaseHeld).
    if (!it.release && this.reAsk.mustWait(it)) {
      this.inflight.delete(it.frame.id)
      return
    }
    // a spoken message that still waits for the session is marked again when it is handed over
    if (!f.handsfree && !f.share_content && f.text.trim()) ctx.handsfree?.turns.typed(f.thread_id)
    await ctx.emit(
      textNotification({
        thread,
        messageId: f.client_msg_id,
        ts: f.ts,
        text: f.text,
        writtenAt: f.original_ts,
        ...(f.intent === 'what_did_i_miss' ? { askedSince: prev ?? 'the start' } : {}),
        files,
        notes,
        // the signed /share page: the typed note is owner words, the shared material is data
        shareContent: f.share_content,
        extraMeta: refMeta,
        clock: clockMeta(ctx, thread.id, f.ts, f.client_msg_id),
        ...(replyTo ? { replyTo } : {}),
      }),
    )
    this.noteHandedOver([it.frame.id, f.client_msg_id])
    this.afterHandOver(f.ts, thread.id, f.client_msg_id)
    this.done(it, [f.client_msg_id])
  },

  /**
   * What follows a hand-over that already happened: the owner's last-word time and the phone's `delivered` receipt. Each step is
   * best effort and the next one runs whatever the last did, so a store write that throws here cannot skip the receipt, the
   * unseen record, or the caller's `done()` (which marks the frame seen and consumes it).
   */
  afterHandOver(this: Inbound, ts: string, threadId: string, messageId: string) {
    const { ctx } = this
    try {
      bumpLastOwnerTs(ctx, ts)
    } catch (e) {
      ctx.log.warn('last owner time not kept after a hand-over', { error: (e as Error).message })
    }
    try {
      this.afterOwnerNotify(threadId, messageId)
    } catch (e) {
      ctx.log.warn('delivery bookkeeping failed after a hand-over', { error: (e as Error).message })
    }
  },

  /**
   * Reply: the message replied to travels with the new one, but only a message of this same thread (a reply_to naming another
   * thread's message must not carry that thread's words into this thread's session). Read before the new row is recorded.
   */
  replyContext(this: Inbound, f: Of<'message'>) {
    if (!f.reply_to) return undefined
    const q = this.ctx.store.getMessage(f.reply_to)
    if (!q || q.thread_id !== f.thread_id) return { id: f.reply_to }
    return {
      id: f.reply_to,
      author: q.author,
      text: agentReads(this.ctx, q) ?? q.transcript?.text ?? undefined,
      ...(q.imported ? { imported: true as const } : {}),
    }
  },

  afterOwnerNotify(this: Inbound, threadId: string, messageId: string) {
    // A message the router gave to a thread's own worker is not persisted here (SeenTracker.routerOwns): the router tracks it.
    // One that fell back to this session is, so a main session that dies with it in flight is reported.
    try {
      this.ctx.seen.add(threadId, messageId)
    } catch (e) {
      // its kv write failed: the receipt below still goes, the phone must learn the message was delivered
      this.ctx.log.warn('unseen record not kept after a hand-over', { error: (e as Error).message })
    }
    this.ctx.transport.sendEphemeral(receiptFrame(this.ctx.clock.now(), messageId, 'delivered'))
  },

  async handleBacklog(this: Inbound, items: Item[]) {
    const { ctx } = this
    // one row per message that is kept, with the files it carried: the rows are cut into notifications below
    const rows: Array<{ it: Item; entry: BacklogItem; files: Array<{ path: string; mime: string; name: string }> }> = []
    for (const it of items) {
      const f = it.frame as Of<'message'>
      if (!ctx.config.thread(f.thread_id)) {
        this.reject(it, 'bad_frame', `unknown thread ${f.thread_id}`, [f.client_msg_id])
        continue
      }
      it.message = f
      noteOwnerDevice(ctx, it) // the backlog is only messages not seen before
      const thread = threadRef(ctx, f.thread_id)
      const { files: fs, notes, refMeta } = await this.messageExtras(f)
      const replyTo = this.replyContext(f)
      this.record(this.messageRow(it, f))
      improveThreadName(ctx, f.thread_id, f.text)
      if (refMeta.memory_path)
        notes.push(
          `(attached note: ${oneLine(refMeta.memory_path)}${refMeta.memory_changed ? ', changed since you opened it' : ''})`,
        )
      rows.push({
        it,
        files: fs,
        entry: {
          thread,
          messageId: f.client_msg_id,
          at: f.ts,
          local: localTime(f.ts, ctx.config.config.timezone),
          text: f.text,
          ...(replyTo ? { replyTo } : {}),
          // outside material: wrapped as data exactly as the single-message path does, file names included
          ...(f.share_content && (Object.keys(f.share_content).length > 0 || fs.length > 0)
            ? {
                noteFiles: notes,
                shared: wrapShared(
                  f.share_content,
                  'Shared page',
                  undefined,
                  fs.map((x) => x.name),
                ),
              }
            : { noteFiles: [...fs.map((x) => shownName(x.name)), ...notes] }),
        },
      })
    }
    if (!rows.length) return
    const oldest = Math.min(...items.map((i) => this.receivedAtOf(i)))
    const now = ctx.clock.now()
    // Cut into notifications of at most BACKLOG_PART_BYTES (a guess: Claude Code's own limit is not known). Each part is
    // acknowledged right after its own notification is handed over, so a failure on part 3 leaves parts 3.. unconsumed.
    for (let at = 0; at < rows.length; ) {
      let size = 0
      let end = at
      while (end < rows.length && (end === at || size + backlogRowBytes(rows[end]?.entry) <= BACKLOG_PART_BYTES))
        size += backlogRowBytes(rows[end++]?.entry)
      const part = rows.slice(at, end)
      at = end
      const frames = part.map((r) => r.it.frame as Of<'message'>)
      const newest = frames[frames.length - 1]?.client_msg_id
      // a page shared without a word is no typed message either
      if (newest && frames.every((f) => f.handsfree || (f.share_content !== undefined && !f.text.trim())))
        noteSpokenBacklog(ctx, newest)
      await ctx.emit(
        backlogNotification({
          items: part.map((r) => r.entry),
          offlineMs: now - oldest,
          defaultThread: defaultThreadRef(ctx),
          ts: new Date(now).toISOString(),
          files: part.flatMap((r) => r.files),
          clock: { local_time: localTime(new Date(now).toISOString(), ctx.config.config.timezone) },
        }),
      )
      for (const { it } of part) this.noteHandedOver([it.frame.id, (it.frame as Of<'message'>).client_msg_id])
      try {
        bumpLastOwnerTs(ctx, part[part.length - 1]?.it.frame.ts ?? new Date(now).toISOString())
      } catch (e) {
        ctx.log.warn('last owner time not kept after a hand-over', { error: (e as Error).message })
      }
      for (const { it } of part) {
        const f = it.frame as Of<'message'>
        try {
          this.afterOwnerNotify(f.thread_id, f.client_msg_id)
        } catch (e) {
          ctx.log.warn('delivery bookkeeping failed after a hand-over', { error: (e as Error).message })
        }
        this.done(it, [f.client_msg_id])
      }
    }
  },
}
