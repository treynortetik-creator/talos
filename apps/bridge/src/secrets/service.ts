// The private card for a password or key (protocol secret-card.ts, #2464): the Mac's side.
//
//   - `request` makes the card (kind 'secret', minted here only) with a fresh key pair for it; the private half is in `pending`, in this
//     process's memory, and goes when the card is answered, killed, expires or the bridge restarts.
//   - `give` takes the owner's signed `secret.give` (inbound-reads.ts has checked the signature and that its id is new): it refuses a frame
//     whose card id, name, agent or public key is not what this card sent out, opens the seal, takes off the one line end a paste brings,
//     writes the one key file, forgets the value and says so. Two answers at once: the first wins, the second is refused.
//   - The value is a local in `give` and nowhere else: it is not passed to a message, a card, a log, an error or the ledger.
//   - Settings' list, replace and delete (`keys`) use the same writer; a replacement field is a one-time key with no card.
//   - A key the owner pasted in a chat (`keys` op `new`, #2500) is the same one-time field for a name that is not taken: it never replaces a key.
import {
  bindingFrom,
  Card,
  type CardT,
  type Frame,
  type FrameOf,
  findPastedKey,
  newId,
  newSecretKeyPair,
  openSecret,
  payloadHash,
  SECRET_CARD_FEATURE,
  SECRET_CARD_LIFETIME_MS,
  SECRET_CARDS_OPEN_MAX,
  SECRET_PLAIN_NAME_MAX,
  SECRET_TOOL_WAIT_MS,
  SECRET_WORDING,
  SecretCardPayload,
  type SecretCardPayloadT,
  type SecretKeyRowT,
  secretLine,
  secretNameFrom,
  threadSessionMode,
  trimPastedLineEnd,
  validateCard,
} from '@talos-app/protocol'
import type { ResolutionRecord } from '../cards-ledger.ts'
import { type BridgeContext, threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { secretOutcomeNotification } from '../notify.ts'
import { isFleetLead } from '../peer/fleet.ts'
import { assertFrameFits } from '../transport.ts'
import {
  agentFolder,
  deleteKeyFile,
  KeyFileError,
  keyFileExists,
  keyPath,
  readIndex,
  sweepTempKeyFiles,
  writeIndex,
  writeKeyFile,
} from './files.ts'

/** How long one tool call waits for the owner before it says "still waiting" (the card stays open; asking again waits on the same card). */
export { SECRET_TOOL_WAIT_MS }
/** How long an outcome is kept after its note reached the agent: an agent told "still waiting" that calls again before reading it gets the answer, not a second card. */
export const SECRET_NOTED_OUTCOME_MS = 120_000
/** A replacement field made from Settings lives this long. */
export const SECRET_SETTINGS_FIELD_MS = 5 * 60_000

type Of<T extends Frame['type']> = FrameOf<T>

type Pending = {
  cardId: string
  /** 'card' has a card in the thread; 'settings' is a one-time field for replacing a saved key; 'new' is one for a key the owner pasted. */
  kind: 'card' | 'settings' | 'new'
  priv: CryptoKey
  pub: string
  name: string
  label: string
  reason?: string
  agent: string
  agentKey: string
  threadId: string
  path: string
  busy: boolean
  waiters: Array<(answer: string) => void>
  timer?: unknown
}

type KeysAnswer = Omit<Of<'secret.keys_result'>, 'v' | 'id' | 'ts' | 'type' | 'relay' | 'request_id'>
export type GiveAnswer = { state: 'saved' | 'refused'; text: string }

const TAKEN = 'You already have a key with that name. Choose another name.'

const quote = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`
const usage = (name: string, path: string) =>
  `${name}="$(cat ${quote(path)})" your-command. Never print it, never write it into another file.`
const say = (t: string, v: Record<string, string>) => t.replace(/\{(\w+)\}/g, (_m, k: string) => v[k] ?? '')

export class SecretCards {
  private relayFeatures: readonly string[] = []
  private recovered = false
  private readonly pending = new Map<string, Pending>()
  /** What a card ended with while no tool call was waiting: read once by the next call, gone after `endedMs`, and gone when the key is deleted. */
  private readonly ended = new Map<string, { text: string; until: number }>()
  /** The cards this bridge ended at its own start (the Mac restarted): the only ones whose answer may say so. */
  private readonly restarted = new Set<string>()
  /** Test seam: how long a tool call waits. */
  waitMs = SECRET_TOOL_WAIT_MS
  /** Test seam: how long an outcome nobody was waiting for is kept. */
  endedMs = SECRET_CARD_LIFETIME_MS
  /** Test seam: how long it is kept once its note has gone out. */
  endedAfterNoteMs = SECRET_NOTED_OUTCOME_MS

  constructor(private readonly ctx: BridgeContext) {}

  setRelayFeatures(features: readonly string[]): void {
    this.relayFeatures = features
    if (!this.recovered) {
      this.recovered = true
      void this.recover().catch((e) =>
        this.ctx.log.warn('secret card recovery failed', { error: (e as Error).message }),
      )
    }
  }

  /** This relay carries the sealed value and the Mac is connected to it. */
  available(): boolean {
    return this.ctx.transport.live && this.relayFeatures.includes(SECRET_CARD_FEATURE)
  }

  private openFor(agentKey: string): Pending[] {
    return [...this.pending.values()].filter((p) => p.kind === 'card' && p.agentKey === agentKey)
  }

  private wait(p: Pending, signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve) => {
      let done = false
      const finish = (a: string) => {
        if (done) return
        done = true
        this.ctx.clock.clearTimeout(t)
        signal?.removeEventListener('abort', onAbort) // a thread's connection signal lives for days: nothing of this request stays on it
        const at = p.waiters.indexOf(finish)
        if (at >= 0) p.waiters.splice(at, 1) // a call that stopped waiting is no listener: a later answer goes to the agent as a notice
        resolve(a)
      }
      const t = this.ctx.clock.setTimeout(
        () =>
          finish(
            'still waiting: the owner has not answered yet. The card stays open for a day; call request_secret again with the same name to keep waiting, or carry on without it.',
          ),
        this.waitMs,
      )
      const onAbort = () => finish('stopped waiting')
      p.waiters.push(finish)
      // a call that ended before the owner answered is no listener either: for Main, its own call's cancel signal; for a thread with its own
      // agent, the hub connection closing (a restart) or the stop its session sends over the hub (a Stop leaves the connection open)
      if (signal?.aborted) finish('stopped waiting')
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** The tool's whole job. Returns the words the agent is given; never a value. */
  async request(
    a: {
      threadId: string
      agentKey: string
      agent: string
      label: string
      name: string
      reason: string
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const { ctx } = this
    if (!this.available())
      return 'not available: update the app or relay. Do not ask the owner to paste the value into the chat instead.'
    // the key pair first: from the checks below to `pending.set` there is no await, so parallel calls cannot both pass them
    const pair = await newSecretKeyPair()
    if (signal?.aborted) return 'stopped waiting' // the call ended before there was a card: none is posted
    const earlier = this.takeEnded(a.agentKey, a.name)
    if (earlier !== undefined) return earlier
    const same = this.openFor(a.agentKey).find((p) => p.name === a.name)
    if (same) return this.wait(same, signal)
    if (this.openFor(a.agentKey).length >= SECRET_CARDS_OPEN_MAX)
      return `failed: ${SECRET_CARDS_OPEN_MAX} requests are already open for you. Wait for the owner to answer one.`
    const now = ctx.clock.now()
    const path = keyPath(ctx.paths.home, a.agentKey, a.name)
    const old = readIndex(ctx.paths.home).find((r) => r.agent_key === a.agentKey && r.name === a.name)
    const payload: SecretCardPayloadT = {
      v: 1,
      pub: pair.pub,
      name: a.name,
      agent: a.agent,
      agent_key: a.agentKey,
      path,
      ...(old && keyFileExists(ctx.paths.home, a.agentKey, a.name) ? { replaces: old.saved_at } : {}),
    }
    const parsed = Card.safeParse({
      id: newId('c'),
      thread_id: a.threadId,
      kind: 'secret',
      title: a.label,
      summary: a.reason,
      destination: [],
      fields: [],
      attachments: [],
      primary_label: SECRET_WORDING.save,
      kill_label: SECRET_WORDING.decline,
      allow_edit: false,
      allow_revise: false,
      risk: 'low',
      origin: 'chat',
      payload,
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending',
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + SECRET_CARD_LIFETIME_MS).toISOString(),
    })
    if (!parsed.success) return 'failed: the card could not be drawn.'
    const card: CardT = parsed.data
    if (validateCard(card).length) return 'failed: the card could not be drawn.'
    card.payload_hash = payloadHash(bindingFrom(card))
    try {
      assertFrameFits(cardCreateFrame(now, card))
    } catch {
      return 'failed: the card is too large to send.'
    }
    const p: Pending = {
      cardId: card.id,
      kind: 'card',
      priv: pair.privateKey,
      pub: pair.pub,
      name: a.name,
      label: a.label,
      reason: a.reason,
      agent: a.agent,
      agentKey: a.agentKey,
      threadId: a.threadId,
      path,
      busy: false,
      waiters: [],
    }
    // in memory BEFORE the card exists anywhere: an answer can never arrive for a card with no private half
    this.pending.set(card.id, p)
    ctx.ledger.create(card, 'bridge')
    // listening before the card leaves: an answer, a decline or an expiry that comes back fast finds this call waiting
    const waiting = this.wait(p, signal)
    try {
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
    } catch (e) {
      ctx.ledger.expire(card.id)
      this.drop(p, `failed: the card could not be sent to the app (${(e as Error).message}).`)
      return waiting
    }
    ctx.expiry?.sync()
    return waiting
  }

  /** Forgets one request: its private key, its timer, and tells whoever waits. */
  private drop(p: Pending, answer?: string): void {
    this.pending.delete(p.cardId)
    if (p.timer !== undefined) this.ctx.clock.clearTimeout(p.timer)
    const waiters = p.waiters.splice(0)
    if (answer !== undefined) {
      if (waiters.length === 0 && p.kind === 'card') this.tellAgent(p, answer)
      for (const w of waiters) w(answer)
    }
  }

  /** The card ended with nobody waiting on it: the agent hears it as a notice in its thread, and the next call reads it once. Never a value. */
  private tellAgent(p: Pending, answer: string): void {
    const { ctx } = this
    const now = ctx.clock.now()
    // kept until the note is out, so a call that arrives in between still gets the outcome and makes no second card; once the note has
    // been passed on, a later call is a new request and the outcome is gone. If the note cannot be passed on, it stays as the fallback.
    const k = `${p.agentKey}:${p.name}`
    const mine = { text: answer, until: now + this.endedMs }
    this.ended.set(k, mine)
    const text = `Your request_secret for ${p.name} ended after you stopped waiting: ${answer}`
    ctx
      .emit(
        secretOutcomeNotification({
          thread: threadRef(ctx, p.threadId),
          cardId: p.cardId,
          text,
          ts: new Date(now).toISOString(),
          forMain: p.agentKey === 'main',
        }),
      )
      .then(() => {
        // the note is out: the outcome stays only a short while, for an agent that calls again before it has read the note
        mine.until = Math.min(mine.until, ctx.clock.now() + this.endedAfterNoteMs)
      })
      .catch((e) => ctx.log.warn('secret card outcome not passed to the agent', { error: (e as Error).message }))
  }

  private takeEnded(agentKey: string, name: string): string | undefined {
    const k = `${agentKey}:${name}`
    const e = this.ended.get(k)
    this.ended.delete(k)
    return e && e.until > this.ctx.clock.now()
      ? `${e.text} (the answer just given to your earlier request; call request_secret again to ask anew)`
      : undefined
  }

  /** The owner pressed No thanks (inbound-cards.ts has settled the card). */
  onKilled(cardId: string): void {
    const p = this.pending.get(cardId)
    if (p) this.drop(p, 'declined')
  }

  /** The card is gone without an answer: it ran out, or the relay never took it. */
  onCardGone(cardId: string): void {
    const p = this.pending.get(cardId)
    if (p) this.drop(p, 'expired')
  }

  /**
   * Takes the card out of the ledger (which also judges its expiry) BEFORE anything is written: null when it ended another way
   * meanwhile. A settings field has no card. A card that ran out while the Mac slept is ended here, as its timer would have.
   */
  private claim(p: Pending): { resolution?: ResolutionRecord } | null {
    const { ctx } = this
    if (p.kind !== 'card') return {}
    const now = ctx.clock.now()
    const r = ctx.ledger.resolve(
      {
        card_id: p.cardId,
        action: 'primary',
        payload_hash: ctx.ledger.get(p.cardId)?.payload_hash ?? '',
        ts: new Date(now).toISOString(),
      },
      now,
    )
    if (!r.ok) {
      if ('newlyExpired' in r && r.newlyExpired)
        void ctx.expiry
          ?.announce(p.cardId, 'expired')
          .catch((e) => ctx.log.warn('card expiry failed', { error: (e as Error).message }))
      return null
    }
    ctx.expiry?.cancel(p.cardId)
    return { resolution: r.resolution }
  }

  /** The card's two updates after its answer: resolved, then done or failed with the words. */
  private async finishCard(
    p: Pending,
    claim: { resolution?: ResolutionRecord },
    state: 'done' | 'failed',
    ok: boolean,
    text: string,
  ): Promise<void> {
    const { ctx } = this
    if (p.kind !== 'card' || !claim.resolution) return
    const now = ctx.clock.now()
    const at = new Date(now).toISOString()
    await ctx.transport
      .sendDurable(cardUpdateFrame(now, { card_id: p.cardId, state: 'resolved', resolution: claim.resolution }))
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    ctx.ledger.finish(p.cardId, ok)
    await ctx.transport
      .sendDurable(cardUpdateFrame(now, { card_id: p.cardId, state, result: { ok, text, at } }))
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  /**
   * The owner's sealed value. The signature and the new id were checked by the caller. Everything below says words only.
   */
  async give(f: Of<'secret.give'>): Promise<GiveAnswer> {
    const { ctx } = this
    const refuse = (text: string): GiveAnswer => ({ state: 'refused', text })
    const p = this.pending.get(f.card_id)
    if (!p)
      return refuse(
        this.restarted.has(f.card_id) ? say(SECRET_WORDING.restarted, { agent: f.agent }) : SECRET_WORDING.closed,
      )
    // what the owner signed must be what this card sent out: a relay that swapped the key, the name or the agent is seen here
    if (f.name !== p.name || f.agent !== p.agent || f.pub !== p.pub) {
      ctx.log.security('secret give refused: it differs from the card', { card: p.cardId })
      return refuse("That didn't match the card, so nothing was saved. Ask for a new card.")
    }
    if (p.busy) return refuse('This card is already being answered.')
    p.busy = true // no await between the check and this line: two answers at once cannot both pass
    let value: string | null = null
    try {
      value = await openSecret({ sealed: f.sealed, privateKey: p.priv, cardId: p.cardId, name: p.name, agent: p.agent })
      if (value === null) return refuse("Your entry couldn't be read. Try again.")
      value = trimPastedLineEnd(value)
      if (value === '') return refuse('Nothing was entered.')
      // still this request after the await (a No thanks or an expiry may have ended it), and still open in the ledger, BEFORE a write
      if (this.pending.get(p.cardId) !== p) return refuse(SECRET_WORDING.closed)
      // a key of this name was saved since the field was made: a pasted key never replaces one
      if (p.kind === 'new' && this.taken(p.agentKey, p.name, p.label)) {
        this.drop(p)
        return refuse(TAKEN)
      }
      const claim = this.claim(p)
      if (!claim) return refuse(SECRET_WORDING.closed)
      let path: string
      try {
        path = writeKeyFile(ctx.paths.home, p.agentKey, p.name, value)
      } catch (e) {
        const why = e instanceof KeyFileError ? e.message : "Your Mac couldn't save the key."
        const text = keyFileExists(ctx.paths.home, p.agentKey, p.name)
          ? `${why} ${SECRET_WORDING.failedUnchanged}`
          : why
        await this.finishCard(p, claim, 'failed', false, text)
        this.drop(p, `failed: ${text}`)
        return refuse(text)
      }
      value = ''
      this.noteSaved(p)
      const text = say(SECRET_WORDING.saved, { name: p.label })
      await this.finishCard(p, claim, 'done', true, text)
      this.drop(p, `saved as ${p.name}. Use it only like this: ${usage(p.name, path)}`)
      return { state: 'saved', text }
    } finally {
      value = ''
      p.busy = false
    }
  }

  private noteSaved(p: Pending): void {
    const { ctx } = this
    const row: SecretKeyRowT = {
      name: p.name,
      agent: p.agent,
      agent_key: p.agentKey,
      label: p.label,
      ...(p.reason ? { reason: p.reason } : {}),
      saved_at: new Date(ctx.clock.now()).toISOString(),
      path: keyPath(ctx.paths.home, p.agentKey, p.name),
    }
    try {
      const rows = readIndex(ctx.paths.home).filter((r) => !(r.agent_key === p.agentKey && r.name === p.name))
      writeIndex(ctx.paths.home, [...rows, row])
    } catch (e) {
      ctx.log.warn('saved-keys list not updated', { error: (e as Error).message })
    }
  }

  /** The agent was told the owner saved a key called `label`: how to use it, from the agent's own folder only. Never a value, never a card. */
  savedUsage(agentKey: string, label: string): string {
    const row = this.rowCalled(agentKey, secretNameFrom(label), label)
    return row
      ? `saved as ${row.name}. Use it only like this, with the variable name your command needs: ${usage(row.name, keyPath(this.ctx.paths.home, agentKey, row.name))}`
      : 'not found: no key with that name is saved for you. Ask for it with a private card (request_secret without saved).'
  }

  /** The saved key the owner calls `label`, else the one kept under `name`. */
  private rowCalled(agentKey: string, name: string, label: string): SecretKeyRowT | undefined {
    const home = this.ctx.paths.home
    const rows = readIndex(home).filter((r) => r.agent_key === agentKey && keyFileExists(home, agentKey, r.name))
    return rows.find((r) => r.label.toLowerCase() === label.toLowerCase()) ?? rows.find((r) => r.name === name)
  }

  /** The name is on a saved key of this agent, or on a card that waits for one. */
  private taken(agentKey: string, name: string, label: string): boolean {
    return (
      keyFileExists(this.ctx.paths.home, agentKey, name) ||
      this.rowCalled(agentKey, name, label) !== undefined ||
      this.openFor(agentKey).some((p) => p.name === name)
    )
  }

  // ---- Settings -> Saved keys ----

  /** The list, a one-time field for a replacement, or a delete. Names and dates only. */
  async keys(f: Of<'secret.keys'>): Promise<KeysAnswer> {
    const { ctx } = this
    const home = ctx.paths.home
    if (f.op === 'new') return this.prepareNew(f)
    const rows = readIndex(home).filter((r) => keyFileExists(home, r.agent_key, r.name))
    if (f.op === 'list') return { ok: true, keys: rows }
    const row = rows.find((r) => r.agent_key === f.agent_key && r.name === f.name)
    if (!row) return { ok: false, text: "That key isn't saved any more." }
    if (f.op === 'delete') {
      try {
        deleteKeyFile(home, row.agent_key, row.name)
        this.ended.delete(`${row.agent_key}:${row.name}`)
        writeIndex(
          home,
          readIndex(home).filter((r) => !(r.agent_key === row.agent_key && r.name === row.name)),
        )
      } catch (e) {
        return { ok: false, text: e instanceof KeyFileError ? e.message : "Your Mac couldn't delete the key." }
      }
      return { ok: true, text: `Deleted. ${SECRET_WORDING.deleteNote}` }
    }
    if (!this.available()) return { ok: false, text: 'Update the app or the relay to replace a key.' }
    return this.openField({
      kind: 'settings',
      name: row.name,
      label: row.label,
      agent: row.agent,
      agentKey: row.agent_key,
      path: row.path,
    })
  }

  /** A one-time field for a key the owner pasted: the thread decides whose it is, and only the label is the page's. */
  private async prepareNew(f: Of<'secret.keys'>): Promise<KeysAnswer> {
    const { ctx } = this
    const no = (text: string): KeysAnswer => ({ ok: false, text })
    if (!this.available()) return no('Update the app or the relay to save a key.')
    const thread = ctx.config.thread(f.thread_id ?? '')
    // the thread that takes jobs from other installs has no keys of the owner's (request_secret refuses it too)
    if (!thread || thread.archived || isFleetLead(ctx.config.config, thread.id))
      return no("A key can't be saved in this chat.")
    const label = secretLine(f.label, SECRET_PLAIN_NAME_MAX)
    if (!label) return no('Give the key a short name.')
    if (findPastedKey(label)) return no('That is a key, not a name. Give it a short name.')
    const name = secretNameFrom(label)
    const agentKey = threadSessionMode(ctx.config.config, thread.id) === 'dedicated' ? agentFolder(thread.id) : 'main'
    if (this.taken(agentKey, name, label)) return no(TAKEN)
    const agent = thread.name
    return this.openField({ kind: 'new', name, label, agent, agentKey, path: keyPath(ctx.paths.home, agentKey, name) })
  }

  /** A fresh key pair and five minutes to answer: a field with no card. */
  private async openField(
    a: Pick<Pending, 'name' | 'label' | 'agent' | 'agentKey' | 'path'> & { kind: 'settings' | 'new' },
  ): Promise<KeysAnswer> {
    const { ctx } = this
    const pair = await newSecretKeyPair()
    const p: Pending = {
      ...a,
      cardId: newId('c'),
      priv: pair.privateKey,
      pub: pair.pub,
      threadId: '',
      busy: false,
      waiters: [],
    }
    p.timer = ctx.clock.setTimeout(() => this.drop(p), SECRET_SETTINGS_FIELD_MS)
    this.pending.set(p.cardId, p)
    return { ok: true, prepared: { card_id: p.cardId, pub: pair.pub, name: p.name, agent: p.agent, path: p.path } }
  }

  // ---- a restart ends every open card, visibly ----

  async recover(): Promise<void> {
    const { ctx } = this
    sweepTempKeyFiles(ctx.paths.home)
    for (const state of ['pending', 'resolved'] as const)
      for (const row of ctx.ledger.list(state)) {
        if (row.binding.kind !== 'secret' || row.actor !== 'bridge' || this.pending.has(row.id)) continue
        this.restarted.add(row.id)
        const now = ctx.clock.now()
        const at = new Date(now).toISOString()
        const who = SecretCardPayload.safeParse(row.binding.payload)
        const again = say(SECRET_WORDING.restarted, { agent: who.success ? who.data.agent : 'your agent' })
        const text = state === 'pending' ? again : `Talos restarted before this finished. ${again}`
        if (state === 'pending') {
          if (!ctx.ledger.expire(row.id)) continue
          ctx.expiry?.cancel(row.id)
          await ctx.transport
            .sendDurable(
              cardUpdateFrame(now, {
                card_id: row.id,
                state: 'expired',
                reason: 'restarted',
                result: { ok: false, text, at },
              }),
            )
            .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
        } else {
          if (!ctx.ledger.finish(row.id, false)) continue
          await ctx.transport
            .sendDurable(cardUpdateFrame(now, { card_id: row.id, state: 'failed', result: { ok: false, text, at } }))
            .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
        }
      }
  }
}
