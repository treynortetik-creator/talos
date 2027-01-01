// Replying to Slack as the bot (#1812, part 2b): `slack_reply` and `slack_whoami`, the approval card, and the send.
//
// A reply answers a RECORD (slack-reply-records.ts): the agent names an inbound event, never a channel or a token. Every reply goes
// through the same checks (record, thread, the connection asked of the relay, identity, status). With a card, the owner's own signed tap
// sends it, and the BRIDGE sends, not the agent: the approved binding's body (the owner may have edited it) is what goes. With the
// owner's switch on for that connection (`slack_auto_reply`), the same checks pass and it goes at once. Either way the owner gets a
// line in the thread. The token is read only inside SlackBots.send.
import { randomUUID } from 'node:crypto'
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  ConnId,
  clipUnits,
  newId,
  payloadHash,
  validateCard,
} from '@talos-app/protocol'
import type { LedgerRow } from './cards-ledger.ts'
import { type BridgeContext, postSystemNotice, threadRef } from './context.ts'
import { doneCardWaits } from './done-note.ts'
import { cardCreateFrame, cardUpdateFrame } from './frames-out.ts'
import type { SlackBots } from './slack-bots.ts'
import {
  isSlackSendCard,
  SLACK_CARD_EXPIRY_MS,
  SLACK_CARD_TEXT,
  type SlackSendMarkT,
  sendMarkOf,
  whereText,
} from './slack-reply-card.ts'
import { findReplyRecord, type ReplyRecord } from './slack-reply-records.ts'
import {
  hasBroadcast,
  NOTIFY_WARNING,
  neutralisedSentence,
  neutraliseMentions,
  REPLY_SENTENCES,
  REPLY_TEXT_MAX,
} from './slack-send.ts'
import { assertFrameFits, RelayRejectedError } from './transport.ts'

/** The durable mark written before the post and cleared after it: one found at start means the bridge stopped between the two. */
export const SENDING_PREFIX = 'slack-sending/'

export type Answer = { ok: boolean; text: string }
const yes = (text: string): Answer => ({ ok: true, text })
const no = (text: string): Answer => ({ ok: false, text })

const MISSING =
  "That Slack message can't be answered: it is unknown, or older than 7 days. Only a Slack bot DM or mention that reached you can be answered, and only by its event_id."
const OTHER_THREAD = 'That Slack message or connection belongs to another thread, so nothing was sent.'

/** The first 80 characters of a reply, on one line, for the owner's thread line. */
const preview = (text: string) => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > 80 ? `${clipUnits(one, 80)}…` : one
}

export class SlackReply {
  /** Cards whose send is in flight in this process (recovery leaves them alone). */
  private readonly running = new Set<string>()
  /** How long main spends on one slack_reply for a thread's own session; the hub allows it more (RPC_TIMEOUT_BY_TOOL). */
  static readonly RPC_BOUND_MS = 140_000

  constructor(
    private readonly ctx: BridgeContext,
    private readonly bots: SlackBots,
  ) {}

  /** The checks every reply passes, with or without a card. The record, the connection, the thread, the identity. */
  private async checked(a: {
    thread: string
    event_id: string
    worker: boolean
  }): Promise<{ ok: true; record: ReplyRecord; name: string } | { ok: false; say: string }> {
    const { ctx } = this
    const found = findReplyRecord(ctx.store, ctx.clock.now(), a.event_id)
    if (!found.ok) return { ok: false, say: MISSING }
    const record = found.record
    if (record.thread !== a.thread) return { ok: false, say: OTHER_THREAD }
    const gate = await this.bots.prepareReply(record.connection, {
      team_id: record.reply_to.team_id,
      bot_user_id: record.reply_to.bot_user_id,
    })
    if (!gate.ok) return gate
    // a thread's own session answers only its own connections
    if (a.worker && gate.thread !== a.thread) return { ok: false, say: OTHER_THREAD }
    return { ok: true, record, name: gate.name }
  }

  /** `slack_reply`. `thread` is the thread the caller proved or named; `worker` is true for a thread's own session. */
  async reply(a: { thread: string; event_id: string; text: string; worker: boolean }): Promise<Answer> {
    const { ctx } = this
    if (ctx.mode !== 'live' || ctx.superseded || ctx.closing) return no('slack_reply needs the live main bridge.')
    if (typeof a.text !== 'string' || a.text.trim() === '' || a.text.length > REPLY_TEXT_MAX)
      return no(REPLY_SENTENCES.badText)
    if (!ctx.config.thread(a.thread)) return no(`Unknown thread "${a.thread}".`)
    const c = await this.checked(a)
    if (!c.ok) return no(c.say)
    const { record, name } = c
    const to = record.reply_to
    const mark: SlackSendMarkT = {
      connection: record.connection,
      channel: to.channel,
      ...(to.thread_ts ? { thread_ts: to.thread_ts } : {}),
      event_id: a.event_id as SlackSendMarkT['event_id'],
    }
    ctx.config.refresh()
    if (ctx.config.config.slack_auto_reply?.[record.connection] === true)
      return this.sendAtOnce(a.thread, name, mark, a.text, record)
    return this.askOwner(a.thread, name, mark, a.text)
  }

  // ---- no card: the owner's switch is on ------------------------------------------------------------------------------------

  private async sendAtOnce(
    thread: string,
    name: string,
    mark: SlackSendMarkT,
    text: string,
    record: ReplyRecord,
  ): Promise<Answer> {
    const { ctx } = this
    // A durable mark before the post, cleared after the thread line: one left at start means the bridge stopped in between (recover()).
    // a random suffix, not a counter: a counter restarts at 0 in a new process and could take a leftover mark's key
    const key = `${SENDING_PREFIX}auto-${mark.event_id}-${randomUUID()}`
    this.running.add(key)
    ctx.store.kvSet(key, JSON.stringify({ thread, channel: mark.channel, at: new Date(ctx.clock.now()).toISOString() }))
    // no card shows the owner this text, so what would notify a whole channel goes out as plain words
    const n = neutraliseMentions(text)
    const said = n.broadcast || n.group ? ` ${neutralisedSentence(n)}` : ''
    try {
      const out = await this.bots.send(
        mark.connection,
        {
          channel: mark.channel,
          thread_ts: mark.thread_ts,
          text: n.text,
          team_id: record.reply_to.team_id,
          bot_user_id: record.reply_to.bot_user_id,
        },
        // the owner may turn the switch off while this waits its turn: it is read again right before the post
        () => {
          ctx.config.refresh()
          return ctx.config.config.slack_auto_reply?.[mark.connection] === true ? undefined : REPLY_SENTENCES.switchOff
        },
      )
      if (out.kind === 'sent') {
        await this.line(
          thread,
          `Replied in Slack as ${await this.botLabel(mark.connection, name)} in ${whereText(mark.channel, mark.thread_ts)}: ${preview(n.text)}`,
        )
        return yes(`Sent to \`${mark.channel}\`.${said}`)
      }
      await this.line(thread, `Not sent to Slack as the bot of ${name}. ${out.say}`)
      return no(out.say)
    } finally {
      this.running.delete(key)
      ctx.store.kvDelete(key)
    }
  }

  /** "@bot" from the saved token's own bot (auth.test), or the connection's name when Slack cannot be asked right now. */
  private async botLabel(conn: string, name: string): Promise<string> {
    const w = await this.bots.whoami(conn).catch(() => undefined)
    return w?.ok ? `@${w.bot}` : `the bot of ${name}`
  }

  // ---- a card ---------------------------------------------------------------------------------------------------------------

  private pendingFor(eventId: string): LedgerRow | undefined {
    return this.ctx.ledger
      .list('pending')
      .find((r) => r.actor === 'bridge' && isSlackSendCard(r.binding) && sendMarkOf(r.binding)?.event_id === eventId)
  }

  private async askOwner(thread: string, name: string, mark: SlackSendMarkT, text: string): Promise<Answer> {
    const { ctx } = this
    // No await runs between this check and ledger.create below, so two calls at once cannot both pass it (test: R1-4).
    const waiting = this.pendingFor(mark.event_id)
    if (waiting)
      return yes(`card ${waiting.id} pending, expires ${waiting.expires_at} (already waiting for that message)`)
    const now = ctx.clock.now()
    const shownName = clipUnits(name.replace(/\p{Cc}/gu, ' ').trim(), 60)
    const sentence = `Send as the bot of ${shownName} to ${whereText(mark.channel, mark.thread_ts)}`
    const parsed = Card.safeParse({
      id: newId('c'),
      thread_id: thread,
      kind: 'message' as const,
      title: clipUnits(`Reply in Slack as ${shownName}`, 120),
      summary: clipUnits(sentence, 280),
      destination: [{ label: 'Slack', value: clipUnits(sentence, 500) }],
      body: text,
      body_format: 'plain' as const,
      fields: [],
      attachments: [],
      warning: hasBroadcast(text) ? `${NOTIFY_WARNING} ${SLACK_CARD_TEXT.switchHint}` : SLACK_CARD_TEXT.switchHint,
      primary_label: SLACK_CARD_TEXT.primary,
      kill_label: SLACK_CARD_TEXT.kill,
      allow_edit: true,
      allow_revise: false,
      risk: 'high' as const,
      origin: 'chat' as const,
      payload: { v: 1, slack_send: mark },
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending' as const,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + SLACK_CARD_EXPIRY_MS).toISOString(),
    })
    if (!parsed.success) return no('The reply could not be made into a card. Nothing was sent.')
    const card: CardT = parsed.data
    const issues = validateCard(card)
    if (issues.length) return no(`The reply could not be made into a card (${issues.join(', ')}). Nothing was sent.`)
    card.payload_hash = payloadHash(bindingFrom(card))
    const frame = cardCreateFrame(now, card)
    try {
      assertFrameFits(frame)
    } catch {
      return no('The reply is too big to show as a card. Nothing was sent.')
    }
    ctx.ledger.create(card, 'bridge')
    let state: string
    try {
      state = (await ctx.transport.sendDurable(frame)).state
    } catch (e) {
      if (e instanceof RelayRejectedError) {
        ctx.ledger.expire(card.id) // the relay will never show it
        ctx.expiry?.cancel(card.id)
        return no('The relay refused the card. Nothing was sent.')
      }
      throw e
    }
    ctx.expiry?.sync()
    return yes(
      `card ${card.id} pending, expires ${card.expires_at}${state === 'acked' ? '' : ' (relay unreachable; queued)'}`,
    )
  }

  /**
   * The owner answered the card (inbound has checked the signed tap, the hash and the edits, and moved the ledger). Only an approval
   * sends, and it sends what was APPROVED: `approved` carries the owner's edited text. Kill and revise end the card with no send.
   */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', approved: CardBinding): Promise<void> {
    const { ctx } = this
    const thread = row.thread_id
    if (action !== 'primary') {
      await this.tell(thread, SLACK_CARD_TEXT.killed)
      return
    }
    const mark = sendMarkOf(approved)
    if (!mark || !isSlackSendCard(approved)) return this.outcome(row, thread, false, SLACK_CARD_TEXT.unreadable)
    // The card warned about a broadcast only when its own text held one. An edit that adds one the owner was not warned about is sent
    // as plain words (not refused: the rest of the owner's edit still goes out as approved).
    const warned = row.binding.warning?.includes(NOTIFY_WARNING) === true
    const n = warned ? undefined : neutraliseMentions(approved.body ?? '')
    const text = n ? n.text : (approved.body ?? '')
    const said = n && (n.broadcast || n.group) ? ` ${neutralisedSentence(n)}` : ''
    // what the owner approved must still be the record's target (the card is bound, the record is the bridge's own memory)
    const found = findReplyRecord(ctx.store, ctx.clock.now(), mark.event_id)
    const r = found.ok ? found.record : undefined
    if (
      !r ||
      r.connection !== mark.connection ||
      r.reply_to.channel !== mark.channel ||
      r.reply_to.thread_ts !== mark.thread_ts ||
      r.thread !== thread
    )
      return this.outcome(row, thread, false, SLACK_CARD_TEXT.gone)
    const sendingKey = `${SENDING_PREFIX}${row.id}`
    this.running.add(row.id)
    ctx.store.kvSet(sendingKey, new Date(ctx.clock.now()).toISOString())
    let out: Awaited<ReturnType<SlackBots['send']>>
    try {
      out = await this.bots.send(mark.connection, {
        channel: mark.channel,
        thread_ts: mark.thread_ts,
        text,
        team_id: r.reply_to.team_id,
        bot_user_id: r.reply_to.bot_user_id,
      })
    } finally {
      this.running.delete(row.id)
    }
    if (out.kind === 'sent') {
      await this.outcome(row, thread, true, `Sent to \`${mark.channel}\`.${said}`)
      await this.line(
        thread,
        `Replied in Slack as ${await this.botLabel(mark.connection, this.nameOf(row))} in ${whereText(mark.channel, mark.thread_ts)}: ${preview(text)}`,
      )
    } else await this.outcome(row, thread, false, out.kind === 'maybe' ? out.say : `Not sent. ${out.say}`)
    ctx.store.kvDelete(sendingKey)
  }

  private nameOf(row: LedgerRow): string {
    return row.binding.title.replace(/^Reply in Slack as /, '')
  }

  /** Ends the card (result on the card), tells the owner in the thread and the agent in a notification. */
  private async outcome(row: LedgerRow, thread: string, ok: boolean, text: string): Promise<void> {
    const { ctx } = this
    if (!ctx.ledger.finish(row.id, ok)) return // ended by someone else meanwhile: say nothing more
    const at = new Date(ctx.clock.now()).toISOString()
    await ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: row.id,
          state: ok ? 'done' : 'failed',
          result: { ok, text: clipUnits(text, 500), at },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    await this.tell(thread, text, ok, ok && doneCardWaits(ctx, row))
  }

  /** The owner's line in the thread and the agent's notification, the same words. `later`: the agent reads it with the owner's next message. */
  private async tell(thread: string, text: string, silent = false, later = false): Promise<void> {
    const agent = later ? { agentText: text } : { toAgent: true }
    await postSystemNotice(this.ctx, text, { thread: this.ref(thread), silent, ...agent }).catch((e) =>
      this.ctx.log.warn('slack reply notice not sent', { error: (e as Error).message }),
    )
  }

  /** One line for the owner in the thread, with no notification to the agent. */
  private async line(thread: string, text: string): Promise<void> {
    await postSystemNotice(this.ctx, text, { thread: this.ref(thread), silent: true }).catch((e) =>
      this.ctx.log.warn('slack reply notice not sent', { error: (e as Error).message }),
    )
  }

  private ref(thread: string) {
    return threadRef(this.ctx, this.ctx.config.thread(thread) ? thread : this.ctx.config.config.default_thread)
  }

  /**
   * A restart between the owner's approval and the end of the send leaves a send card on `resolved` with nobody to finish it. Once per
   * process: with a mark the post may have gone out; with none it never started.
   */
  async recover(): Promise<void> {
    const { ctx } = this
    for (const row of ctx.ledger.list('resolved')) {
      if (row.actor !== 'bridge' || !isSlackSendCard(row.binding) || row.resolution?.action !== 'primary') continue
      if (this.running.has(row.id)) continue
      const key = `${SENDING_PREFIX}${row.id}`
      const marked = ctx.store.kvGet(key) !== undefined
      await this.outcome(row, row.thread_id, false, marked ? SLACK_CARD_TEXT.mayNot : SLACK_CARD_TEXT.restarted)
      ctx.store.kvDelete(key)
    }
    // a send with no card: the post may have gone out, and nothing else will ever say so
    for (const key of ctx.store.kvKeys(`${SENDING_PREFIX}auto-`)) {
      if (this.running.has(key)) continue
      let m: { thread?: unknown; channel?: unknown } = {}
      try {
        m = JSON.parse(ctx.store.kvGet(key) ?? '{}') as typeof m
      } catch {
        // an unreadable mark is still cleared below, and said without a place
      }
      const where = typeof m.channel === 'string' ? ` to \`${m.channel.replace(/[^A-Za-z0-9]/g, '')}\`` : ''
      await this.tell(
        typeof m.thread === 'string' ? m.thread : ctx.config.config.default_thread,
        `A Slack reply as the bot may have been sent${where}: the bridge stopped while sending it. Look in Slack before sending it again.`,
        true,
      )
      ctx.store.kvDelete(key)
    }
  }

  /** Main's wait for one reply, kept under the hub's allowance for the tool: past it the answer says the post may or may not have gone. */
  private bounded(p: Promise<Answer>): Promise<Answer> {
    let timer: unknown
    const late = new Promise<Answer>((resolve) => {
      timer = this.ctx.clock.setTimeout(
        () =>
          resolve(
            no(
              'Slack is slow to answer, so that reply may or may not have been sent. Look in the thread before sending it again.',
            ),
          ),
        SlackReply.RPC_BOUND_MS,
      )
    })
    return Promise.race([p, late]).finally(() => this.ctx.clock.clearTimeout(timer))
  }

  /** A worker's call, run for the thread its connection proved at hello and never one the arguments name. */
  async rpc(
    thread: string,
    tool: 'slack_reply' | 'slack_whoami',
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; text: string }> {
    try {
      if (tool === 'slack_whoami')
        return await this.whoami({ connection: typeof args.connection === 'string' ? args.connection : '', thread })
      const { thread_id, event_id, text } = args
      if (thread_id !== thread)
        return {
          ok: false,
          text: `This session belongs to thread "${thread}" and can only reply from it. Nothing was sent.`,
        }
      if (typeof event_id !== 'string' || typeof text !== 'string')
        return { ok: false, text: 'slack_reply needs an event_id and a text. Nothing was sent.' }
      return await this.bounded(this.reply({ thread, event_id, text, worker: true }))
    } catch (e) {
      this.ctx.log.warn('hub: slack tool failed', { tool, error: (e as Error).message })
      return { ok: false, text: `The main bridge could not run ${tool}. Nothing was sent.` }
    }
  }

  async whoami(a: { connection: string; thread?: string }): Promise<Answer> {
    const { ctx } = this
    if (ctx.mode !== 'live' || ctx.superseded || ctx.closing) return no('slack_whoami needs the live main bridge.')
    if (!ConnId.safeParse(a.connection).success) return no("There's no Slack bot connection with that id.")
    if (a.thread !== undefined) {
      const g = await this.bots.prepareReply(a.connection)
      if (!g.ok) return no(g.say)
      if (g.thread !== a.thread) return no(OTHER_THREAD)
    }
    const w = await this.bots.whoami(a.connection)
    if (!w.ok) return no(w.say)
    return yes(`Replies from "${w.name}" go out as @${w.bot} in ${w.team}.`)
  }
}
