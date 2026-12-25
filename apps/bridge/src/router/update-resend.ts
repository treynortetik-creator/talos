// A thread's turn that an Update now cut off is OFFERED again, never sent by itself. Nothing here can tell whether the cut turn
// already did something (an always-allowed send, a Bash `git push`), so a second run could repeat it: the owner decides.
//
// The Mac's updater writes `update-interrupted.json` ({"v":1,"at":"<ISO time>","version":"..","commit":"<40 hex>","threads":["<id>",..]}) in its own
// auto-update folder right before the swap. The bridge accepts it only when it could not have come from anywhere else:
//   - the folder and the file are the bridge user's own, with no group or other access (0700 / 0600), and not links;
//   - it names the commit this bridge runs (the release's git sha: the manifest's x.y.z is never the bridge's own version name), and
//     this bridge started after the file's time (an older bridge leaves it alone);
//   - it is at most `MARKER_MAX_AGE_MS` old, and it is deleted the first time it is accepted (read once).
// Even then it can only cause an offer: a card in the thread, "Talos updated while <name> was working on this. It may have stopped
// partway." with Send again and Dismiss. A tap of Send again (the owner's signed card.resolve, in the app) sends one marked copy of each
// message named on the card, once; the message is the one this bridge recorded when the owner sent it, never text from the file or the card.
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  newId,
  payloadHash,
  validateCard,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import { type BridgeContext, threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { redelivered } from '../main-resend.ts'
import { type Notification, textNotification } from '../notify.ts'
import { threadLinks } from '../thread-links.ts'
import { assertFrameFits } from '../transport.ts'

/** A list older than this is from an earlier update: it names nothing now. */
export const MARKER_MAX_AGE_MS = 60 * 60 * 1000
/** How long the offer stays on the owner's screen. */
export const OFFER_EXPIRY_MS = 24 * 60 * 60 * 1000
/** At most this many messages of one thread ride on one offer (the newest). */
export const OFFER_MAX_MESSAGES = 5
const KINDS = new Set(['text', 'file'])

export type InterruptedList = { at: number; commit: string; threads: Set<string> }
export type ReadResult = { list: InterruptedList | null; why: string }

/** The same commit, whether one side is a short sha (at least 7 hex characters) or both are whole. */
export const sameCommit = (a: string, b: string | undefined): boolean => {
  if (!b || !/^[0-9a-f]{7,40}$/.test(a) || !/^[0-9a-f]{7,40}$/.test(b)) return false
  return a.startsWith(b) || b.startsWith(a)
}

function unsafe(path: string, mode: 'file' | 'dir', uid: number | undefined): string | null {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(path)
  } catch {
    return 'absent'
  }
  if (mode === 'file' ? !st.isFile() : !st.isDirectory()) return 'not_plain'
  if (uid !== undefined && st.uid !== uid) return 'wrong_owner'
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) return 'wrong_mode'
  return null
}

/**
 * The marker's content when it is the one the Mac's updater just wrote for this bridge, else null with the reason. A file that can
 * never be right (wrong owner or mode, not a file, torn, too old) is deleted; one that is right for another bridge (an older one still
 * running, or another version) is left where it is.
 */
export function readInterrupted(
  path: string,
  o: { now: number; startedAt: number; commit: string | undefined; uid?: number | undefined },
): ReadResult {
  const drop = (why: string): ReadResult => {
    try {
      unlinkSync(path)
    } catch {}
    return { list: null, why }
  }
  const uid = o.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  const f = unsafe(path, 'file', uid)
  if (f === 'absent') return { list: null, why: 'absent' }
  if (f) return drop(f)
  const d = unsafe(dirname(path), 'dir', uid)
  if (d) return { list: null, why: `folder_${d}` } // never trusted; the file in it is not ours to remove
  let v: unknown
  try {
    v = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return drop('unreadable')
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return drop('not_a_marker')
  const m = v as Record<string, unknown>
  if (m.v !== 1 || typeof m.at !== 'string' || typeof m.commit !== 'string' || !Array.isArray(m.threads))
    return drop('not_a_marker')
  const at = Date.parse(m.at)
  if (Number.isNaN(at) || at > o.now + 60_000 || o.now - at > MARKER_MAX_AGE_MS) return drop('stale')
  if (!sameCommit(m.commit, o.commit)) return { list: null, why: 'other_commit' }
  if (o.startedAt < at) return { list: null, why: 'bridge_older' }
  const threads = new Set(m.threads.filter((t): t is string => typeof t === 'string'))
  try {
    unlinkSync(path) // read once
  } catch {}
  return { list: { at, commit: m.commit, threads }, why: 'accepted' }
}

/** When the owner last ended a thread's turn by hand (Stop, Restart, Start fresh): kept per thread, in the bridge's store. */
export const turnEndedKey = (thread: string) => `turn_ended:${thread}`
export function noteTurnEnded(ctx: Pick<BridgeContext, 'store' | 'clock'>, thread: string): void {
  ctx.store.kvSet(turnEndedKey(thread), String(ctx.clock.now()))
}
/** Did the owner end this thread's turn by hand at or after `at`? */
export function turnEndedSince(ctx: Pick<BridgeContext, 'store'>, thread: string, at: number): boolean {
  const n = Number(ctx.store.kvGet(turnEndedKey(thread)))
  return Number.isFinite(n) && n >= at
}

/** An owner text or file this bridge held for a thread: the only kind that is ever offered again. */
export function offerable(n: Notification | undefined): n is Notification {
  return !!n && n.meta.trust === 'owner' && KINDS.has(n.meta.kind ?? '') && !n.meta.redelivered
}

/**
 * An owner text that went to Main, which keeps no route row for it: rebuilt from the message the bridge stored when it arrived. Text only. A
 * file, a share or a message that is no longer stored is not rebuilt (undefined): the card shows no words and a tap says it is gone.
 */
export function storedOwnerText(ctx: BridgeContext, id: string): Notification | undefined {
  const m = ctx.store.getMessage(id)
  if (m?.author !== 'owner' || m.kind !== 'text' || !m.text || m.imported) return undefined
  if (m.attachments.length || m.share_content || m.refs?.length) return undefined
  const links = threadLinks(ctx, { ...m, text: m.text })
  return textNotification({
    thread: threadRef(ctx, m.thread_id),
    messageId: m.id,
    ts: m.created_at,
    text: m.text,
    notes: links.notes,
    extraMeta: links.meta,
  })
}

/** What the card shows of one message: its first line, without control characters, at most 80 characters. */
export function shownLine(n: Notification | undefined): string {
  const first = (n?.content ?? '').split('\n').find((l) => l.trim() !== '') ?? ''
  const clean = [...first]
    .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
    .join('')
    .trim()
  return clipUnits(clean, 80) || '(no text)'
}

/** The card's fields for these messages, in order: what the owner reads is what a tap sends, and the payload hash binds it. */
export const fieldsFor = (held: (id: string) => Notification | undefined, ids: string[]) =>
  ids.map((id, i) => ({
    key: `m${i + 1}`,
    label: `Message ${i + 1}`,
    value: shownLine(held(id)),
    editable: false,
    multiline: false,
  }))

/** The copy that goes out on a tap: its own id, marked, with the update's line (or, for a message left unanswered, that line). */
export function updateCopy(n: Notification, why: 'update' | 'unanswered' = 'update'): Notification {
  const c = redelivered(n, why)
  return { content: c.content, meta: { ...c.meta, message_id: `${n.meta.message_id}~again` } }
}

/** The same card for a message a session read and never answered (#2058): its own title, body and button; the rest is shared. */
export const UNANSWERED_ASK_TEXT = {
  title: (name: string) => clipUnits(`${name} read your message but didn't answer`, 120),
  body: (name: string) => `${name} read your message but didn't answer. You can ask again.`,
  summary: 'It read your message and stopped without answering.',
  warning: 'Asking again sends your message once more. The agent may have done part of it already.',
  primary: 'Ask again',
} as const

export const UPDATE_RESEND_TEXT = {
  title: (name: string) => clipUnits(`Talos updated while ${name} was working`, 120),
  body: (name: string) => `Talos updated while ${name} was working on this. It may have stopped partway.`,
  sent: (n: number) => (n === 1 ? 'Sent it again.' : `Sent ${n} messages again.`),
  dismissed: 'Left as it is.',
  already: 'It was already sent again.',
  answered: 'Your agent has already answered.',
  notFromHere: 'Open the card in the app to send it again.',
  gone: "Talos no longer holds that message, so it can't be sent again. Send it again yourself.",
  failed: 'Talos could not send it again. Send it again yourself.',
  /** Some went and some did not: say which, by the lines the owner saw on the card. */
  partial: (sent: number, missed: string[]) =>
    `${sent > 0 ? `Sent ${sent} again. ` : 'Talos could not send it again. '}${missed.length === 1 ? 'This one did not go' : 'These did not go'}: ${missed.map((l) => `"${l}"`).join(', ')}. Send ${missed.length === 1 ? 'it' : 'them'} again yourself.`,
} as const

/** A card of this offer (the `config` kind, told apart by its payload, like the permission-mode card). */
export function isUpdateResendCard(binding: Pick<CardBinding, 'kind' | 'payload'>): boolean {
  if (binding.kind !== 'config') return false
  const p = binding.payload as Record<string, unknown> | null | undefined
  return typeof p === 'object' && p !== null && typeof p.update_resend === 'object' && p.update_resend !== null
}

/** Has this message had its answer, by the reply debt's own record (a post in its thread, or `no_answer`)? */
const answered = (ctx: BridgeContext, id: string): boolean => {
  const state = ctx.seen?.debt?.get(id)?.state
  return state === 'answered' || state === 'no_answer'
}

const resentKey = (id: string) => `update_resent:${id}`
const resendingKey = (id: string) => `update_resending:${id}`
/** Did a copy of this message go out on a tap? A claim left by a crash counts too (it may have gone). */
export const askedAgain = (store: Pick<BridgeContext['store'], 'kvGet'>, id: string): boolean =>
  store.kvGet(resentKey(id)) !== undefined || store.kvGet(resendingKey(id)) !== undefined

type Deps = {
  /** The owner's message as this bridge recorded it when it was handed to a thread, by id. */
  held(id: string): Notification | undefined
  /** The same path every owner message takes to a thread (the router's own). */
  route(n: Notification): Promise<void>
}

export class UpdateResendCards {
  constructor(
    private readonly ctx: BridgeContext,
    private readonly deps: Deps,
  ) {}

  /**
   * The message a card line stands for. A route row the router still holds is the held message. For a card about a message a session read
   * and never answered, Main's messages (which have no route row) are found in the stored message too; an update's card never does:
   * once the route is pruned, that message is gone.
   */
  private held(id: string, why: 'unanswered' | 'update' | undefined): Notification | undefined {
    return this.deps.held(id) ?? (why === 'unanswered' ? storedOwnerText(this.ctx, id) : undefined)
  }

  /** One offer for one thread's cut turn. False when none could be shown (the caller then says the plain words). */
  async offer(a: { thread: string; name: string; ids: string[]; why?: 'unanswered' }): Promise<boolean> {
    const { ctx } = this
    const now = ctx.clock.now()
    const ids = a.ids.slice(-OFFER_MAX_MESSAGES)
    // nothing of it can be sent again (a file, a copy already sent again, a message no longer held): the plain row says it, a button would not work
    if (a.why === 'unanswered' && !ids.some((id) => offerable(this.held(id, a.why)))) return false
    const parsed = Card.safeParse({
      id: newId('c'),
      thread_id: a.thread,
      kind: 'config' as const,
      title: a.why === 'unanswered' ? UNANSWERED_ASK_TEXT.title(a.name) : UPDATE_RESEND_TEXT.title(a.name),
      summary: a.why === 'unanswered' ? UNANSWERED_ASK_TEXT.summary : 'It may have stopped partway.',
      destination: [{ label: 'Thread', value: clipUnits(a.name, 80) }],
      body: a.why === 'unanswered' ? UNANSWERED_ASK_TEXT.body(a.name) : UPDATE_RESEND_TEXT.body(a.name),
      body_format: 'plain' as const,
      fields: fieldsFor((id) => this.held(id, a.why), ids),
      attachments: [],
      warning:
        a.why === 'unanswered'
          ? UNANSWERED_ASK_TEXT.warning
          : 'Sending it again repeats the whole request, including anything the agent had already done.',
      primary_label: a.why === 'unanswered' ? UNANSWERED_ASK_TEXT.primary : 'Send again',
      kill_label: 'Dismiss',
      allow_edit: false,
      allow_revise: false,
      risk: 'low' as const,
      origin: 'background' as const,
      payload: { v: 1, update_resend: { thread: a.thread, ids, ...(a.why ? { why: a.why } : {}) } },
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending' as const,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + OFFER_EXPIRY_MS).toISOString(),
    })
    if (!parsed.success) return false
    const card: CardT = parsed.data
    if (validateCard(card).length) return false
    card.payload_hash = payloadHash(bindingFrom(card))
    try {
      assertFrameFits(cardCreateFrame(now, card))
    } catch {
      return false
    }
    ctx.ledger.create(card, 'bridge')
    try {
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
    } catch (e) {
      ctx.ledger.expire(card.id)
      ctx.expiry?.cancel(card.id)
      ctx.log.warn('update resend offer not sent', { error: (e as Error).message })
      return false
    }
    ctx.expiry?.sync()
    return true
  }

  /** Ends each Ask again card whose every message has had its answer since. An update's card stays: the answer may be to half of it. */
  async closeAnswered(): Promise<void> {
    const { ctx } = this
    for (const row of ctx.ledger.list('pending')) {
      if (!isUpdateResendCard(row.binding)) continue
      const p = (row.binding.payload as { update_resend: { ids?: unknown; why?: unknown } }).update_resend
      if (p.why !== 'unanswered' || !Array.isArray(p.ids) || !p.ids.every((id) => answered(ctx, String(id)))) continue
      if (!ctx.ledger.closeUnasked(row.id)) continue
      ctx.expiry?.cancel(row.id)
      // no result: the apps then say "Finished", which claims nothing
      await ctx.transport
        .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: row.id, state: 'done' }))
        .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    }
  }

  /** The owner answered (inbound has checked the tap and moved the ledger). Only the in-app Send again sends anything. */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', via: string): Promise<void> {
    if (action !== 'primary') return this.end(row, true, UPDATE_RESEND_TEXT.dismissed)
    if (via !== 'card.resolve') return this.end(row, false, UPDATE_RESEND_TEXT.notFromHere)
    const p = (
      row.binding.payload as { update_resend?: { thread?: unknown; ids?: unknown; why?: unknown } } | undefined
    )?.update_resend
    const why = p?.why === 'unanswered' ? 'unanswered' : 'update'
    const ids = Array.isArray(p?.ids) ? p.ids.filter((i): i is string => typeof i === 'string') : []
    if (!ids.length || ids.length > OFFER_MAX_MESSAGES) return this.end(row, false, UPDATE_RESEND_TEXT.failed)
    const { ctx } = this
    // asked at the tap too: the card may still be open on a phone that was offline when the answer came
    const done = (id: string) => why === 'unanswered' && answered(ctx, id)
    if (ids.every(done)) return this.end(row, true, UPDATE_RESEND_TEXT.answered, true)
    // what the owner was shown must still be what would go: the card's own lines against the held messages now
    const shown = row.binding.fields.map((f) => f.value)
    if (ids.length !== shown.length || ids.some((id, i) => !done(id) && shownLine(this.held(id, why)) !== shown[i]))
      return this.end(row, false, UPDATE_RESEND_TEXT.gone)
    let sent = 0
    let gone = 0
    let failed = 0
    const missed: string[] = [] // the card's own lines for what did not go
    for (const [i, id] of ids.entries()) {
      const key = resentKey(id)
      const claim = resendingKey(id)
      // once per message, whoever taps and however often
      if (done(id) || askedAgain(ctx.store, id)) continue
      const n = this.held(id, why)
      if (!offerable(n) || n.meta.thread_id !== row.thread_id) {
        gone++
        missed.push(shown[i] ?? '')
        continue
      }
      ctx.store.kvSet(claim, String(ctx.clock.now())) // before the send: a second tap or a crash never sends it twice
      try {
        await this.deps.route(updateCopy(n, why))
        ctx.store.kvSet(key, String(ctx.clock.now())) // sent: only now, after it was queued
        sent++
      } catch (e) {
        failed++
        missed.push(shown[i] ?? '')
        ctx.log.error('update resend failed', { error: (e as Error).message })
      } finally {
        ctx.store.kvDelete(claim)
      }
    }
    ctx.log.info('update resend tapped', { card: row.id, sent, gone, failed })
    if (sent > 0 && missed.length === 0) return this.end(row, true, UPDATE_RESEND_TEXT.sent(sent))
    if (sent > 0 || failed > 0) return this.end(row, false, UPDATE_RESEND_TEXT.partial(sent, missed))
    return this.end(row, false, gone ? UPDATE_RESEND_TEXT.gone : UPDATE_RESEND_TEXT.already)
  }

  /** `nothingRan`: nothing was sent, so the app shows these words as the card's headline. */
  private async end(row: LedgerRow, ok: boolean, text: string, nothingRan = false): Promise<void> {
    const { ctx } = this
    ctx.ledger.finish(row.id, ok)
    await ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: ok ? 'done' : 'failed',
          result: {
            ok,
            text: clipUnits(text, 500),
            at: new Date(ctx.clock.now()).toISOString(),
            ...(nothingRan ? { ran: false as const } : {}),
          },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }
}
