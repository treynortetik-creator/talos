// `card` and `card_result` (spec 4.4, 4.5). The binding goes into the Mac ledger BEFORE card.create is sent, so a
// resolve can never arrive for a card the ledger does not know.
import {
  AGENT_CARD_KINDS,
  BRIDGE_PAYLOAD_KEYS,
  bindingFrom,
  Card,
  type CardT,
  cardOffersAlways,
  clipUnits,
  isAgentCardKind,
  newId,
  payloadHash,
  validateCard,
} from '@talos-app/protocol'
import { allowWithoutCard, alwaysAllowedNow } from '../always-allow.ts'
import { cliFields, isHighRiskCommand, isReservedField, parseCliArg } from '../card-cli.ts'
import { closeReplaced, refuseCardLater, sendCard } from '../card-replace.ts'
import { type BridgeContext, touchThread } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { CARD_EXPIRY_S, MAX_PENDING_CARDS } from '../heartbeat/cards.ts'
import { WAKE_ENDED_TEXT } from '../heartbeat/prompt.ts'
import { ASKED_AGAIN, stepCutOff } from '../step-jobs/service.ts'
import { assertFrameFits, type DurableResult, OutboxEnqueueError, RelayRejectedError } from '../transport.ts'
import { mintRisk } from '../trust.ts'
import { killLabelProblem, plainNo } from './card-kill-label.ts'
import { ALWAYS_LOAD, fail, needStr, ok, postThreadArg, str, ToolError, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord, WORKER_NO_THREAD } from './define.ts'
import { confirmAnswered, confirmedNote, snapshotUnanswered, uploadAll } from './send.ts'

// Owner call O2: a background card used to die unseen after 30 minutes. It now lives a day, like a chat card; the relay
// sends one reminder about an hour before it expires. (An app card's 10 minutes is a different thing: `APP_CARD_EXPIRY_MS`.)
const DEFAULT_EXPIRY_S = { background: 86_400, chat: 86_400 } as const
const MAX_EXPIRY_S = 604_800

/** Cards a call is replacing right now: a second call cannot replace the same card while the first is in flight. */
const superseding = new Set<string>()

/** Without a relay no app shows a card: said at once, so the agent doesn't wait a day for an answer nobody can give. */
const NO_CARDS_HERE =
  "Nothing was asked and nothing is approved: cards can't be shown here. Don't do it another way. Tell the owner in the chat, in one or two plain sentences, what you wanted to do, and what works instead: you get it ready and they do the last step themselves (you write the message, they send it), or a safer way that needs no approval. If they want to approve such things here later, they need an invite link: Settings, This Mac, Accounts. A yes in the chat doesn't approve it."

/** Tells the app that a card the ledger has just retired is closed. */
function withdraw(ctx: BridgeContext, id: string) {
  ctx.expiry?.cancel(id)
  ctx.transport
    .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: id, state: 'superseded', reason: 'superseded' }))
    .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
}

export const card: ToolRecord = {
  name: 'card',
  _meta: ALWAYS_LOAD,
  group: 'core',
  headless: true,
  ...OWN_THREAD,
  instructions: null,
  told: [],
  description:
    'Ask the owner to approve something. On a card_action with action PRIMARY, do exactly what was approved, then call card_result. "approved without a card" means the owner always allows that kind: do it now. A card has two buttons, yes and no. For a choice between options, use `choices` in reply.',
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      kind: { type: 'string', enum: [...AGENT_CARD_KINDS] },
      title: { type: 'string', description: 'Up to 120 characters.' },
      primary_label: { type: 'string', description: 'The approve button, e.g. "Send", "Deploy to prod", "Pay $40".' },
      kill_label: {
        type: 'string',
        description:
          'The no button, in plain words the owner would say: "No, keep it", "Don\'t send", "Not now", "Cancel order". At most three words, starting with No, Not now, Don\'t, Cancel, Dismiss, Stop or Abort. Never "Kill". Never an option the owner might pick: anything else is refused.',
      },
      risk: {
        type: 'string',
        enum: ['low', 'high'],
        description:
          'high = leaves the app, irreversible, spends or deletes (marked on the card; approved in the app, never from a notification).',
      },
      origin: { type: 'string', enum: ['chat', 'background'] },
      run_id: {
        type: 'string',
        description:
          'A Heartbeat check-in gives you a run id: pass it on every card you make for that run. It changes nothing about the card; a card naming a wake that already ended is refused.',
      },
      destination: {
        type: 'array',
        items: {
          type: 'object',
          properties: { label: { type: 'string' }, value: { type: 'string' } },
          required: ['label', 'value'],
        },
        description: 'Required unless kind is decision or generic.',
      },
      body: { type: 'string' },
      body_format: {
        type: 'string',
        enum: ['markdown', 'plain'],
        description:
          'Default markdown for a decision card, plain for the rest (a generic, message or email body is shown and sent as typed).',
      },
      fields: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            label: { type: 'string' },
            value: { type: 'string' },
            editable: { type: 'boolean' },
            multiline: { type: 'boolean' },
          },
          required: ['key', 'label', 'value'],
        },
      },
      attachments: { type: 'array', items: { type: 'string' }, description: 'Absolute paths.' },
      warning: { type: 'string', description: 'Up to 160 characters, e.g. "Goes outside this app. Can\'t be unsent."' },
      expires_in_s: { type: 'number', description: 'Default 86400 (one day) for background and chat; at most 604800.' },
      payload: { description: 'Your own opaque data, up to 64 KiB. Shown to the owner under Details.' },
      cli: {
        type: 'array',
        items: { type: 'array', items: { type: 'string' } },
        description:
          'talos-app commands Talos runs once the owner approves, each a list of words, e.g. [["peer","remove","work"]]. Allowed: peer accept, link, list, remove, secret-forget; devices list, revoke. `peer link` must be alone.',
      },
      related_event_id: { type: 'string' },
      supersedes: { type: 'string', description: 'Card id this one replaces (after a revise).' },
      allow_edit: { type: 'boolean' },
      allow_revise: { type: 'boolean' },
    },
    required: ['kind', 'title', 'primary_label', 'kill_label', 'risk', 'origin'],
  },
  async handler(ctx, args) {
    let claimed: string | null = null
    let replacesPending = false
    try {
      // Only the bridge's schedule path mints kind:'schedule' (docs/SCHEDULES.md S6.1); the agent uses schedule_propose.
      if (args.kind === 'schedule')
        throw new ToolError("kind 'schedule' cards come from the scheduler only: use schedule_propose, not card")
      // kind:'permission' cards come only from Claude Code's own permission prompts (docs/CLAUDE-CODE.md C3.2). An
      // allowlist, so a kind added to Card later is refused here until someone decides the agent may mint it.
      if (!isAgentCardKind(args.kind)) throw new ToolError(`kind must be one of ${AGENT_CARD_KINDS.join(', ')}`)
      // The kill button is a kill, never one of the owner's options (issue 1621). Only the agent's tool checks this: cards the bridge
      // makes itself ("Keep current", "Not now") do not pass through here.
      for (const field of ['title', 'primary_label'] as const) {
        const v = args[field]
        if (typeof v === 'string' && v.trim() === '')
          throw new ToolError(`${field} must have visible text: the owner reads it on the card`)
      }
      const killProblem = killLabelProblem(args.kill_label)
      if (killProblem !== null) throw new ToolError(killProblem)
      const threadId = postThreadArg(ctx, args)
      // before the first await (the heartbeat lookup, the uploads): a message the owner sends meanwhile is not answered by this card
      const answeredIds = snapshotUnanswered(ctx, threadId)
      const origin = args.origin
      if (origin !== 'chat' && origin !== 'background') throw new ToolError('origin must be chat or background')
      const nowMs = ctx.clock.now()
      // A heartbeat has a thread of its own, and EVERY card made in it follows the heartbeat's rules, whatever run id or origin
      // the agent names: background origin, a day to live at most, three pending at most. `run_id` gives no authority; it can only
      // get a card refused, when it names a wake that is over.
      const runIdArg = str(args.run_id)
      if (args.run_id !== undefined && runIdArg === undefined) throw new ToolError('run_id must be a string')
      if (runIdArg !== undefined && ctx.schedules?.heartbeatRunEnded(runIdArg)) throw new ToolError(WAKE_ENDED_TEXT)
      const hbJob = (await ctx.schedules?.heartbeatJobOfThread(threadId)) ?? null
      const asked = typeof args.expires_in_s === 'number' ? args.expires_in_s : DEFAULT_EXPIRY_S[origin]
      const expiresIn = hbJob ? Math.min(asked, CARD_EXPIRY_S) : asked
      if (!(expiresIn >= 1) || expiresIn > MAX_EXPIRY_S)
        throw new ToolError(`expires_in_s must be between 1 and ${MAX_EXPIRY_S}`)
      // payload keys only the bridge writes (a rule-ask or permission-mode card's own marks): refused, so an agent card cannot pass for
      // one and show an Always allow button that grants nothing
      if (
        typeof args.payload === 'object' &&
        args.payload !== null &&
        BRIDGE_PAYLOAD_KEYS.some((k) => Object.hasOwn(args.payload as object, k))
      )
        throw new ToolError(`payload keys ${BRIDGE_PAYLOAD_KEYS.join(', ')} are reserved for the bridge's own cards`)
      const attachmentPaths = args.attachments
      if (
        attachmentPaths !== undefined &&
        (!Array.isArray(attachmentPaths) || attachmentPaths.some((p) => typeof p !== 'string'))
      )
        throw new ToolError('attachments must be an array of absolute paths')
      // The commands this card carries (card-cli.ts) are written onto it by the bridge from the argvs: what will happen in plain words,
      // the exact commands under "Details", and a check code, all read-only and inside the hash the owner approves. The agent cannot write
      // a field like them, and the bridge, not the agent, runs them on his signed tap in the app.
      let cliFieldsOut: Record<string, unknown>[] = []
      let forceHigh = false
      if (Array.isArray(args.fields) && args.fields.some((f) => isReservedField(f, args.cli !== undefined)))
        throw new ToolError(
          'a field with the key or label the bridge uses for commands (talos_cli, "What will happen", "Details", "Commands check") is reserved: pass the commands as cli',
        )
      if (args.cli !== undefined) {
        const parsedCli = parseCliArg(args.cli)
        if (!parsedCli.ok) throw new ToolError(parsedCli.error)
        // nothing on a card with commands can be changed in the app after the agent wrote it: no editing, no editable field
        if (args.allow_edit === true) throw new ToolError('a card with cli cannot allow edits: leave allow_edit off')
        if (
          Array.isArray(args.fields) &&
          args.fields.some((f) => (f as { editable?: unknown } | null)?.editable === true)
        )
          throw new ToolError('a card with cli cannot have an editable field')
        // linking to another agent, or taking a device's access away, is high risk whatever the agent says
        forceHigh = parsedCli.argvs.some(isHighRiskCommand)
        // `devices revoke <id>` shows a raw id: the bridge looks it up and says whose access goes. An id that is not a device, or is
        // already revoked, is refused; and such a card is always high risk.
        const notes: Record<string, string> = {}
        for (const argv of parsedCli.argvs) {
          if (argv[0] !== 'devices' || argv[1] !== 'revoke') continue
          const d = argv[2] === undefined ? undefined : ctx.devices.get(argv[2])
          if (!argv[2] || !d || d.revoked_at)
            throw new ToolError(`cli names \`devices revoke ${argv[2] ?? ''}\`, which is not an approved device`)
          const name = clipUnits(d.name.replace(/\s+/g, ' ').trim(), 60)
          notes[argv[2]] = `${name}${d.pinned_at ? ` (added ${d.pinned_at.slice(0, 10)})` : ''}`
        }
        cliFieldsOut = cliFields(parsedCli.argvs, notes)
      }
      if (!ctx.env.relayUrl && !alwaysAllowedNow(ctx, args.kind)) throw new ToolError(NO_CARDS_HERE)
      const attachments = await uploadAll(ctx, (attachmentPaths as string[] | undefined) ?? [])
      // the thread may have been archived while the files uploaded (issue 1988): no pending card in a thread the owner cannot see
      postThreadArg(ctx, args)
      const candidate: Record<string, unknown> = {
        id: newId('c'),
        thread_id: threadId,
        kind: args.kind,
        title: args.title,
        destination: args.destination ?? [],
        // a decision card's body is only read. A generic card approves deletes and pushes (`rm build/*.o` must not lose its globs to
        // italics) and a message or email body is what gets sent, so those stay as typed.
        body_format: args.body_format ?? (args.kind === 'decision' ? 'markdown' : 'plain'),
        // the bridge's own lines come first, so what the agent may run is the first thing the owner reads
        fields:
          cliFieldsOut.length && (args.fields === undefined || Array.isArray(args.fields))
            ? [...cliFieldsOut, ...(args.fields ?? [])]
            : (args.fields ?? []),
        attachments,
        primary_label: args.primary_label,
        kill_label: plainNo(String(args.kill_label)),
        risk: forceHigh ? 'high' : mintRisk(ctx.config.config, String(args.kind), args.risk),
        origin: hbJob ? 'background' : origin,
        payload_hash: `sha256:${'0'.repeat(64)}`,
        state: 'pending',
        created_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + expiresIn * 1000).toISOString(),
      }
      for (const k of [
        'body',
        'warning',
        'related_event_id',
        'payload',
        'supersedes',
        'allow_edit',
        'allow_revise',
      ] as const) {
        if (args[k] !== undefined) candidate[k] = args[k]
      }
      if (args.cli !== undefined) candidate.allow_edit = false
      const parsed = Card.safeParse(candidate)
      if (!parsed.success) {
        const i = parsed.error.issues[0]
        throw new ToolError(`invalid card: ${i?.path.join('.') || '(root)'}: ${i?.message ?? 'invalid'}`)
      }
      const c: CardT = parsed.data
      const issues = validateCard(c)
      if (issues.length)
        throw new ToolError(
          `invalid card: ${issues.join(', ')}${issues.includes('duplicate_field_key') ? ' (each field key may be used once)' : ''}`,
        )
      // a card of unknown outcome after a restart (`card_result` can still come) that this one may ask for again: they are tied in the ledger.
      // That card is closed in the app already, so it is not one to replace there.
      const maker = ctx.worker?.thread ?? ''
      const again = ctx.ledger.mayRepeat(c, maker, nowMs)
      if (c.supersedes && ctx.ledger.lateReportOpen(c.supersedes, maker, nowMs)) delete c.supersedes
      // "Always allow" (always-allow.ts): a send kind the owner always allows is approved now, with no card; read from config at
      // this moment, so a kind he removed a second ago is a card again
      const always = alwaysAllowedNow(ctx, c.kind) && cardOffersAlways(c, ctx.config.config)
      // except where a restart left it unknown whether this went out already (a card's outcome, or a job's step): the owner is asked
      const unsure = always ? (again.ask ? ASKED_AGAIN : stepCutOff(ctx, threadId)) : undefined
      if (!ctx.env.relayUrl && (!always || unsure)) throw new ToolError(NO_CARDS_HERE)
      if (unsure) c.summary = unsure
      c.payload_hash = payloadHash(bindingFrom(c))
      // From here to `ledger.create` (or to the close of the old card, for a pass without a card) there is no await: the supersede
      // check, the count of pending cards and the card itself are one step, so two cards made at the same moment cannot both pass
      // a check the other has not yet changed.
      if (typeof c.supersedes === 'string') {
        const t = ctx.ledger.get(c.supersedes)
        if (t && t.thread_id !== threadId) throw new ToolError('supersedes must name a pending card in the same thread')
        // only a card the agent made: a permission prompt, a needs-you dialog, a schedule or settings card is the bridge's, and
        // retiring one would leave the owner a look-alike in its place
        if (t && (t.actor !== 'agent' || !isAgentCardKind(t.binding.kind)))
          throw new ToolError('supersedes must name one of your own cards, not one Talos made')
        // an approval can arrive during the awaits above: a second card beside it would let the same thing be sent twice
        if (t?.resolution?.action === 'primary')
          throw new ToolError(
            `supersedes names card ${c.supersedes}, which the owner already approved: no new card made (leave supersedes out to ask for something new)`,
          )
        replacesPending = t?.state === 'pending'
        const usable = replacesPending && !superseding.has(c.supersedes)
        if (hbJob && !usable) throw new ToolError('supersedes must name a pending card in the same thread')
        if (usable) {
          superseding.add(c.supersedes)
          claimed = c.supersedes
        }
      }
      if (always && !unsure) {
        // A replacement of that card may be pending, or still being sent, or already approved: letting this one pass too would put
        // two versions out
        if (c.supersedes) {
          const waiting = ctx.ledger.pendingReplacement(c.supersedes)
          if (waiting)
            throw new ToolError(
              `supersedes names card ${c.supersedes}, whose replacement card ${waiting.id} is still waiting for the owner: no new card made (wait for the owner to decide ${waiting.id})`,
            )
          const approved = ctx.ledger.decidedReplacement(c.supersedes)
          if (approved?.resolution?.action === 'primary')
            throw new ToolError(
              `supersedes names card ${c.supersedes}, whose replacement ${approved.id} the owner already approved: no new card made (leave supersedes out to ask for something new)`,
            )
        }
        // no card is made, so the one it replaces is closed here, before the notice is awaited
        if (c.supersedes && ctx.ledger.supersede(c.supersedes)) withdraw(ctx, c.supersedes)
        return ok(await allowWithoutCard(ctx, c))
      }
      const createFrame = cardCreateFrame(nowMs, c)
      assertFrameFits(createFrame) // a schema-valid card can still be over the relay's frame limit; refuse it up front
      if (hbJob && claimed === null) {
        const waiting = ctx.ledger
          .list('pending')
          .filter((r) => r.thread_id === threadId && r.actor === 'agent' && r.binding.kind !== 'permission').length
        if (waiting >= MAX_PENDING_CARDS) {
          await ctx.schedules?.heartbeatPlainLine(hbJob, String(args.title ?? ''))
          return ok(
            'Three Heartbeat cards are already pending, so no card was made. The item was posted as a plain line in the thread instead.',
          )
        }
      }
      ctx.ledger.create(c, 'agent', maker, again.ties)
      let r: DurableResult
      try {
        r = await sendCard(ctx, createFrame, replacesPending ? c.supersedes : undefined)
      } catch (e) {
        // the relay will never show this card; do not leave a pending row with a timer
        if (e instanceof RelayRejectedError) refuseCardLater(ctx, c.id)
        throw e
      }
      // The owner can decide the old card while the send waits. The ledger has then retired this one (CardLedger.resolve).
      const decided = c.supersedes ? ctx.ledger.decidedReplacement(c.id) : undefined
      // From here on the card is accepted for delivery. A store that cannot be written is logged and tried again, never a tool
      // error: that would make the agent post the same card twice.
      if (replacesPending) closeReplaced(ctx, c.id, c.supersedes as string)
      if (decided && ctx.ledger.get(c.id)?.state === 'superseded') {
        throw new ToolError(
          `supersedes failed: the owner already decided card ${decided.id} (${decided.resolution?.action}) while its replacement was being sent. The replacement ${c.id} was withdrawn; follow the decision on ${decided.id}`,
        )
      }
      ctx.expiry?.sync()
      try {
        ctx.seen.answered(threadId, answeredIds)
        confirmAnswered(ctx, answeredIds)
      } catch (e) {
        ctx.log.warn('card answer receipt not saved', { error: (e as Error).message })
      }
      const tail = r.state === 'acked' ? '' : ' (relay unreachable; queued)'
      const next = args.cli
        ? 'If approved, Talos runs the commands and posts the result in the thread; you get no message.'
        : 'The answer comes as a message.'
      return ok([`card ${c.id} pending. ${next}${tail}`, ...confirmedNote(ctx, answeredIds)].join('\n'))
    } catch (e) {
      return fail((e as Error).message)
    } finally {
      if (claimed !== null) superseding.delete(claimed)
    }
  },
}

export const cardResult: ToolRecord = {
  name: 'card_result',
  group: 'core',
  headless: false,
  ...WORKER_NO_THREAD,
  instructions: null,
  told: [],
  liveOnly: true,
  description: 'Report the outcome after acting on an approved card (card_action PRIMARY).',
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string' },
      ok: { type: 'boolean' },
      text: { type: 'string', description: 'What happened, up to 500 characters.' },
    },
    required: ['card_id', 'ok', 'text'],
  },
  async handler(ctx, args) {
    try {
      const id = needStr(args, 'card_id')
      if (typeof args.ok !== 'boolean') throw new ToolError('ok must be true or false')
      const text = clipUnits(str(args.text) ?? '', 500)
      const row = ctx.ledger.get(id)
      if (!row) throw new ToolError(`unknown card ${id}`)
      // A schedule card's outcome is the bridge's: it wrote (or failed to write) the job, and only it says what happened (S3.4)
      if (row.actor === 'bridge')
        throw new ToolError(`card ${id} is a scheduler card: the bridge reports its result, not you`)
      // ended by a restart as "may not have reached your agent": the session that made it may still say once how it went
      const by = ctx.worker?.thread ?? ''
      const late = ctx.ledger.lateReportOpen(id, by, ctx.clock.now())
      if (row.state !== 'resolved' && !late)
        throw new ToolError(`card ${id} is not awaiting a result (state: ${row.state})`)
      if (row.resolution?.action !== 'primary')
        throw new ToolError(`card ${id} was not approved; there is nothing to report`)
      const state = args.ok ? 'done' : 'failed'
      const update = cardUpdateFrame(ctx.clock.now(), {
        card_id: id,
        state,
        result: { ok: args.ok, text, at: new Date(ctx.clock.now()).toISOString() },
      })
      // A worker can die at any await: told first, recorded after, or the app would show "in progress" for good. A late report is taken
      // first, since that decides whether it still counts.
      const toldFirst = ctx.worker !== undefined && !late
      if (toldFirst) await ctx.transport.sendDurable(update)
      const taken = late
        ? ctx.ledger.finishLate(id, by, args.ok, ctx.clock.now())
        : ctx.ledger.finish(id, args.ok) && { closed: [] }
      if (!taken) throw new ToolError(`card ${id} is not awaiting a result`)
      touchThread(ctx, row.thread_id)
      try {
        if (!toldFirst) await ctx.transport.sendDurable(update)
      } catch (e) {
        // Nothing will ever tell the app: put the card back so the result can be reported again. A worker's frame can fail outright (hub
        // down, and card.update has no HTTP path); the live bridge's only when it could not be queued.
        if (ctx.worker || e instanceof OutboxEnqueueError) {
          if (late) ctx.ledger.reopenLate(id, by, args.ok, ctx.clock.now(), taken.closed)
          else ctx.ledger.reopen(id, args.ok)
        }
        throw e
      }
      for (const c of taken.closed) withdraw(ctx, c)
      const closed = taken.closed.length
        ? `. Closed as asking for the same again: ${taken.closed.join(', ')} (if it was for something else, make that card again)`
        : ''
      return ok(`card ${id} ${state}${closed}`)
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}
