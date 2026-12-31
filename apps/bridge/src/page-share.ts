// share_page: a link to one version of a page or a file, for people without Talos (docs/ORG-PAGES-SPEC.md, "Share link").
//
// Nothing is shared by the agent's call: it makes one card, and the BRIDGE makes the link on the owner's own signed tap, or at once when
// the owner always allows publishing. The card binds the page, the exact version, the password and the end. The relay keeps the card's id
// with the link (`once`), so asking again after a restart finds the link that was made and never makes a second one.
import {
  BridgePageLinksList,
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  isPageShareCard,
  MediaId,
  makePagePassword,
  newId,
  PAGE_LIMITS,
  PAGE_SHARE_PASSWORD_FIELD,
  PAGE_SHARE_PAYLOAD_KEY,
  PAGES_FULL,
  PageHash,
  PageId,
  PageLink,
  type PageLinkT,
  payloadHash,
  validateCard,
} from '@talos-app/protocol'
import { z } from 'zod'
import { passBridgeCard } from './always-allow.ts'
import { closeReplaced, refuseCardLater, sendCard } from './card-replace.ts'
import type { LedgerRow } from './cards-ledger.ts'
import { toldId } from './config-propose/service.ts'
import { type BridgeContext, postSystemNotice, threadRef } from './context.ts'
import { cardCreateFrame, cardUpdateFrame } from './frames-out.ts'
import type { Notification } from './notify.ts'
import { askPageLinks, type PagePost } from './pages-relay.ts'
import { senderFor } from './tools/send.ts'
import { RelayRejectedError } from './transport.ts'

export type Answer = { ok: boolean; text: string }
const yes = (text: string): Answer => ({ ok: true, text })
const no = (text: string): Answer => ({ ok: false, text })

const Mark = z.object({
  id: z.union([PageId, MediaId]),
  version: PageHash,
  ends_days: z.number().int().min(0).max(365),
  title: z.string(),
  /** How the password was asked for: a made one is another each time, and still the same request. */
  password: z.enum(['made', 'given', 'none']),
  /** Asked by the thread's own session: it gets the answer, not main. */
  session: z.boolean().optional(),
})
type MarkT = z.infer<typeof Mark>
const Args = z.object({
  action: z.enum(['make', 'stop', 'list']),
  page_id: PageId.optional(),
  file_path: z.string().min(1).max(4096).optional(),
  password: z
    .union([
      z.boolean(),
      z
        .string()
        .trim()
        .min(1)
        .max(256)
        .regex(/^[^\r\n]*$/),
    ])
    .default(true),
  ends_days: z
    .union([z.literal(0), z.literal(1), z.literal(7), z.literal(30)], 'it is 1, 7, 30 or 0 (never)')
    .default(30),
})

const CARD_MS = 24 * 3600_000
const TRY_AGAIN_MS = [5_000, 30_000, 120_000]
/** The row of an always-allowed share stays open this long after its answer went out: a stop before that tells the agent again. */
const SETTLE_MS = 30_000
/** A thread session waits 150 s for share_page (hub/client.ts); an answer later than this may miss it. */
export const SHARE_ANSWER_MS = 140_000
const NOT_REACHED = "The owner's Talos server didn't answer"

/** What the server's refusal means, in one sentence for the agent and the card. */
function refusal(r: PagePost): string {
  const code = (r.body as { error?: unknown } | null)?.error
  if (r.status === 404) return "The owner's Talos server needs an update before it can do this."
  if (r.status === 403) return "Sharing by link is turned off on the owner's Talos server."
  if (r.status === 409) return 'It changed after the card was made. Ask again to share it as it is now.'
  if (r.status === 413) return 'It is over 10 MB, too big to share by link.'
  if (r.status === 507) return PAGES_FULL.message
  if (r.status === 410 && code === 'ended') return 'That link was already made and turned off again.'
  if (r.status === 410) return 'It is no page of this thread, or it is gone.'
  return `${NOT_REACHED} as expected (${r.status}).`
}
/** No answer, or one that says nothing about the link: ask again. */
const unsure = (r: PagePost) =>
  r.status === 0 || r.status === 408 || r.status === 429 || (r.status >= 500 && r.status !== 507)

const endWords = (days: number) =>
  days === 0 ? 'Never, until you turn it off' : `${days === 1 ? '1 day' : `${days} days`} after you share it`
const sizeWords = (n: number) =>
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

/** The card, from facts the bridge read itself. `size` only for a file that is not a page. */
export function pageShareCard(a: {
  thread: string
  now: number
  mark: MarkT
  password?: string | undefined
  size?: number | undefined
  replaces?: boolean
  supersedes?: string | undefined
}): CardT | undefined {
  const file = a.size !== undefined
  const parsed = Card.safeParse({
    id: newId('c'),
    thread_id: a.thread,
    kind: 'publish' as const,
    title: `Share “${clipUnits(a.mark.title, 90)}” by link?`,
    summary: `Anyone with the link${a.password ? ' and the password' : ''} can open it.`,
    destination: [{ label: 'Shares', value: file ? `This file, ${sizeWords(a.size ?? 0)}` : 'Only this version' }],
    body_format: 'plain' as const,
    fields: [
      ...(a.password ? [{ key: PAGE_SHARE_PASSWORD_FIELD, label: 'Password', value: a.password }] : []),
      { key: 'ends', label: 'Ends', value: endWords(a.mark.ends_days) },
    ],
    attachments: [],
    ...(a.replaces ? { warning: 'The current link to this page will stop working.' } : {}),
    primary_label: 'Share',
    kill_label: "Don't share",
    allow_edit: false,
    allow_revise: false,
    risk: 'high' as const,
    origin: 'chat' as const,
    payload: { v: 1, [PAGE_SHARE_PAYLOAD_KEY]: a.mark },
    ...(a.supersedes ? { supersedes: a.supersedes } : {}),
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending' as const,
    created_at: new Date(a.now).toISOString(),
    expires_at: new Date(a.now + CARD_MS).toISOString(),
  })
  if (!parsed.success || validateCard(parsed.data).length) return undefined
  return { ...parsed.data, payload_hash: payloadHash(bindingFrom(parsed.data)) }
}

export class PageShare {
  /** Cards whose link is being made in this process: recovery leaves them alone. */
  private readonly running = new Set<string>()

  constructor(private readonly ctx: BridgeContext) {}

  private ask(body: Parameters<typeof askPageLinks>[1]): Promise<PagePost> {
    return askPageLinks(this.ctx.http, body).catch(() => ({ status: 0, body: null }))
  }

  /**
   * `share_page`, for a thread the caller proved or named. `gone` is given for a thread's own session (tighter rules for its files, and the
   * answer is its own): whether its call can still take the answer.
   */
  async run(thread: string, args: Record<string, unknown>, gone?: () => boolean): Promise<Answer> {
    const { ctx } = this
    if (ctx.mode !== 'live' || ctx.superseded || ctx.closing) return no('share_page needs the live main bridge.')
    if (!ctx.env.relayUrl) return no('The owner has no Talos server yet, so nothing can be shared by link.')
    const parsed = Args.safeParse(args)
    if (!parsed.success) {
      const i = parsed.error.issues[0]
      return no(`${i?.path.join('.') || 'share_page'}: ${i?.message ?? 'not right'}`)
    }
    const a = parsed.data
    if (a.action === 'make' ? !a.page_id === !a.file_path : a.action === 'stop' && !a.page_id)
      return no(a.action === 'make' ? 'Give exactly one of page_id or file_path.' : 'stop needs a page_id (see list).')
    if (a.action === 'stop' && a.page_id) {
      const r = await this.ask({ action: 'stop', thread_id: thread, page_id: a.page_id })
      if (r.status !== 200) return no(unsure(r) ? `${NOT_REACHED}. Try again.` : refusal(r))
      return yes((r.body as { stopped?: unknown } | null)?.stopped ? 'The link is off.' : 'It had no link.')
    }
    // asked before anything is uploaded or shown: an older server, or one with sharing off, says so here
    const r = await this.ask({ action: 'list', thread_id: thread, ...(a.page_id ? { page_id: a.page_id } : {}) })
    const known = r.status === 200 ? BridgePageLinksList.safeParse(r.body).data : undefined
    if (!known) return no(unsure(r) ? `${NOT_REACHED}. Try again.` : refusal(r))
    if (a.action === 'list')
      return yes(
        JSON.stringify(
          known.links.map((l) => ({
            page_id: l.page_id,
            title: l.title,
            url: l.url,
            ends: l.expires_at ?? 'never',
            password: l.protected === true,
          })),
        ),
      )
    const asks = {
      ends_days: a.ends_days,
      password: a.password === true ? ('made' as const) : a.password ? ('given' as const) : ('none' as const),
      ...(gone ? { session: true } : {}),
    }
    let mark: MarkT
    let size: number | undefined
    if (a.file_path) {
      const sender = gone ? senderFor(ctx, thread) : undefined
      if (ctx.media.checkUploadable(a.file_path, sender).size > PAGE_LIMITS.versionBytes)
        return no(refusal({ status: 413, body: null }))
      const ref = await ctx.media.upload(a.file_path, sender ? { sender } : {})
      mark = { id: ref.media_id, version: ref.sha256, title: ref.name, ...asks }
      if (ref.mime !== 'text/html') size = ref.size
    } else if (known.page && a.page_id)
      mark = { id: a.page_id, version: known.page.version, title: known.page.title, ...asks }
    else return no(refusal({ status: 410, body: null }))
    const password = a.password === true ? makePagePassword() : a.password || undefined
    const replaces = known.links.some((l) => l.page_id === mark.id)
    // no await from here to the ledger row, so two calls at once cannot both pass
    const waiting = ctx.ledger.list('pending').filter((r) => {
      const m = r.thread_id === thread && isShareRow(r) ? markOf(r.binding) : undefined
      return m?.version === mark.version || m?.id === mark.id
    })
    const same = waiting.find((r) => {
      const m = markOf(r.binding)
      const given = m?.password !== 'given' || passwordOf(r.binding) === password
      const asker = m?.session === mark.session // the answer goes to the one that asked
      return (
        asker && m?.version === mark.version && m.password === mark.password && given && m.ends_days === mark.ends_days
      )
    })
    if (same) return yes(`card ${same.id} already waits for the owner, for the same request. Nothing new was asked.`)
    const card = pageShareCard({
      thread,
      now: ctx.clock.now(),
      mark,
      password,
      size,
      replaces,
      supersedes: waiting[0]?.id,
    })
    return card ? this.askOwner(card, gone) : no('That could not be made into a card. Nothing was shared.')
  }

  private async askOwner(card: CardT, gone?: () => boolean): Promise<Answer> {
    const { ctx } = this
    const old = card.supersedes
    const closeOld = () => {
      if (old) closeReplaced(ctx, card.id, old)
    }
    ctx.ledger.create(card, 'bridge')
    let made: Answer | undefined
    const passed = await passBridgeCard(
      ctx,
      card,
      async (row, approved) => {
        made = await this.make(row, approved, [3_000], gone ?? (() => false))
      },
      () => {
        this.running.add(card.id)
        closeOld()
      },
    )
    if (passed) return made ?? no(`${NOT_REACHED}. Use list to see if the link was made.`)
    try {
      const { state } = await sendCard(ctx, cardCreateFrame(ctx.clock.now(), card), old)
      closeOld()
      ctx.expiry?.sync()
      const later = state === 'acked' ? '' : ' (server unreachable; queued)'
      const instead = old ? `, instead of ${old}` : ''
      return yes(
        `card ${card.id} pending${instead}, expires ${card.expires_at}${later}. The link comes to you after the tap.`,
      )
    } catch (e) {
      if (!(e instanceof RelayRejectedError)) throw e
      refuseCardLater(ctx, card.id) // no app will ever show it
      return no('The server refused the card. Nothing was shared.')
    }
  }

  /** The thread whose own session asked for this share card, or undefined when main did (or it is no share card). */
  askedBy(cardId: string): string | undefined {
    const row = this.ctx.ledger.get(cardId)
    return row && isShareRow(row) && markOf(row.binding)?.session ? row.thread_id : undefined
  }

  /** The owner answered (inbound checked the signed tap and moved the ledger). Only a yes makes a link, and of what the card showed. */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', approved: CardBinding): Promise<void> {
    if (action !== 'primary') {
      const text = `Not shared: “${markOf(row.binding)?.title ?? 'the page'}”. The owner chose not to.`
      await this.tell(row, 'Not shared.', text)
      return
    }
    const thread = this.ctx.config.thread(row.thread_id)
    if (!thread || thread.archived) {
      await this.end(row, no('The thread was archived or deleted before the owner said yes. Nothing was shared.'))
      return
    }
    await this.carryOut(row, approved)
  }

  private async carryOut(row: LedgerRow, approved: CardBinding): Promise<void> {
    if (this.running.has(row.id)) return
    this.running.add(row.id)
    try {
      await this.make(row, approved, TRY_AGAIN_MS)
    } finally {
      this.running.delete(row.id)
    }
  }

  /** `gone`: an always-allowed call that waits for the answer itself, and whether it still can. */
  private async make(
    row: LedgerRow,
    approved: CardBinding,
    waits: readonly number[],
    gone?: () => boolean,
  ): Promise<Answer> {
    const { ctx } = this
    const mark = markOf(approved)
    if (!mark) return this.end(row, no('The card could not be read, so nothing was shared.'), gone)
    const password = passwordOf(approved)
    let r: PagePost
    for (let n = 0; ; n++) {
      r = await this.ask({
        action: 'make',
        thread_id: row.thread_id,
        page_id: mark.id,
        version: mark.version,
        ends_days: mark.ends_days,
        once: row.id,
        ...(password ? { password } : {}),
      })
      if (!unsure(r)) break
      const wait = waits[n]
      // the link may be live: the row stays approved, and the next connect asks again (`once`: never a second link)
      if (wait === undefined || ctx.closing || ctx.superseded) {
        if (gone) this.running.delete(row.id)
        return no(`${NOT_REACHED}. Talos asks again by itself, and the link comes to you then.`)
      }
      await new Promise<void>((done) => ctx.clock.setTimeout(() => done(), wait))
    }
    const link = r.status === 200 ? PageLink.safeParse(r.body).data : undefined
    if (!link) return this.end(row, no(refusal(r)), gone)
    const text = `${linkText(link, password)}${row.binding.warning ? '\nThe earlier link to it stopped working.' : ''}`
    return this.end(row, yes(text), gone, link)
  }

  /** The agent has the answer first, then the card ends: a stop in between tells the agent twice, never not at all. */
  private async end(row: LedgerRow, out: Answer, gone?: () => boolean, link?: PageLinkT): Promise<Answer> {
    const { ctx } = this
    if (ctx.ledger.get(row.id)?.state !== 'resolved') return out // ended by someone else meanwhile
    ctx.log.info('share by link', { card: row.id, thread: row.thread_id, ok: out.ok })
    const face = link ? `Shared by link: ${link.url}` : `Not shared. ${out.text}`
    if (gone && !gone()) {
      // the caller takes it from here: nothing says when it has it, so the row is closed a little later
      const timer = ctx.clock.setTimeout(() => {
        if (ctx.closing) return
        ctx.ledger.finish(row.id, out.ok)
        this.running.delete(row.id)
      }, SETTLE_MS)
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
      return out
    }
    const told = await this.tell(row, face, out.text)
    if (gone) this.running.delete(row.id)
    // no app has the card of an always-allowed one
    if (!told || !ctx.ledger.finish(row.id, out.ok) || row.resolution?.by === 'always_allow') return out
    const at = new Date(ctx.clock.now()).toISOString()
    const result = { ok: out.ok, text: clipUnits(face, 500), at }
    await ctx.transport
      .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: row.id, state: out.ok ? 'done' : 'failed', result }))
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    return out
  }

  /**
   * The owner's line in the thread, with no password in it, and the agent's own words, which have it, for the session that asked. One line
   * per card, however often. False when it did not get out (Talos is stopping): the next connect says it.
   */
  private async tell(row: LedgerRow, text: string, agentText: string): Promise<boolean> {
    const { ctx } = this
    const thread = ctx.config.thread(row.thread_id) ? row.thread_id : ctx.config.config.default_thread
    try {
      await postSystemNotice(ctx, text, {
        id: toldId(row.id),
        thread: threadRef(ctx, thread),
        toAgent: true,
        agentText,
        card: row.id,
        silent: true,
      })
      return true
    } catch (e) {
      ctx.log.warn('share notice not sent', { error: (e as Error).message })
      return false
    }
  }

  /** At every connect: a yes whose link this process is not making is carried out, or its link is found again. */
  async recover(): Promise<void> {
    const left = this.ctx.ledger.list('resolved').filter((r) => isShareRow(r) && r.resolution?.action === 'primary')
    // nothing on this card can be edited, so its binding is what was approved
    await Promise.all(left.map((r) => this.carryOut(r, r.binding)))
  }
}

const linkText = (l: PageLinkT, password: string | undefined) =>
  `Shared “${l.title}”: ${l.url}\n${password ? `Password: ${password}` : 'No password'}\nEnds: ${l.expires_at ?? 'never'}`

export const isShareRow = (row: Pick<LedgerRow, 'actor' | 'binding'>): boolean =>
  row.actor === 'bridge' && row.binding.kind === 'publish' && isPageShareCard(row.binding)

/** The notice that answers a share card: the router gives it to the session that asked. */
export const isShareAnswer = (n: Notification): boolean => n.meta.kind === 'system' && n.meta.card_id !== undefined

const passwordOf = (b: CardBinding) => b.fields.find((f) => f.key === PAGE_SHARE_PASSWORD_FIELD)?.value

function markOf(binding: CardBinding): MarkT | undefined {
  return Mark.safeParse((binding.payload as Record<string, unknown> | undefined)?.[PAGE_SHARE_PAYLOAD_KEY]).data
}
