// The sign-in card, bridge side (docs/OPTION-C.md "Signing in from the phone"; protocol signin-card.ts). The supervisor publishes a
// waiting login in signin.json; this makes the card, takes the owner's signed Send (first answer wins, in the ledger), hands that
// proof to the supervisor in signin-answer.json, and closes the card from what signin.json says came of it. The agent is never told.
// The code lives only in the owner's signed frame and in that answer file, which the supervisor removes as it reads it.
//
// It also tells the supervisor whether to start logins at all: while the relay's `ready` lists signin-card/1 (the web app it ships
// has the code box), signin-app.json is kept fresh.
//
// DialogCards owns this and passes it the dialog cards that carry a sign-in link.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildDialogProof,
  type CardT,
  cleanSignInCode,
  composeSignInCard,
  DIALOG_CARD_ANSWERED_EVENT,
  DIALOG_CARD_POSTED_EVENT,
  dialogOf,
  type ErrorCodeT,
  type Frame,
  newId,
  parseDialogFile,
  SIGNIN_ANSWER_MAX_BYTES,
  SIGNIN_CARD_FEATURE,
  SIGNIN_CLOSED_TEXT,
  SIGNIN_CODE_FIELD,
  SIGNIN_DONE_TEXT,
  SIGNIN_ENDED_TEXT,
  SIGNIN_FILE_MAX_BYTES,
  SIGNIN_FILES,
  SIGNIN_NOT_TAKEN_TEXT,
  SIGNIN_RESULT_WAIT_MS,
  SIGNIN_STATE_FRESH_MS,
  SIGNIN_UNCONFIRMED_TEXT,
  SIGNIN_UNVERIFIED_TEXT,
  SIGNIN_WRONG_CODE_TEXT,
  SignInAnswerFile,
  SignInFile,
  type SignInFileT,
  type SignInOutcomeT,
  type SignInPromptT,
  sha256Hex,
  verifySignInAnswer,
} from '@talos-app/protocol'
import { LAST_OWNER_DEVICE_KEY } from './agent-quiet.ts'
import type { LedgerRow } from './cards-ledger.ts'
import { type BridgeContext, threadRef } from './context.ts'
import { emitEvent } from './events.ts'
import { cardCreateFrame, cardUpdateFrame } from './frames-out.ts'
import { removeFile, writeFileAtomic } from './fsutil.ts'
import { readRegularFile } from './safe-open.ts'
import { assertFrameFits } from './transport.ts'

const KEY = 'signin:'
/** signin-app.json is rewritten when it is this old. The home folder is watched, so each write is also a poll: not too often. */
const APP_BEAT_MS = 15_000
const KEEP_MS = 2 * 24 * 3600_000
const NOT_HANDED_OVER = "Couldn't hand the code to your computer. It was not used."
/** A card that ran out this long before the login does ran out early (a tap that waited too long). */
const EARLY_MS = 30_000
/** Outcomes that are about one answer, not about the link: the login goes on waiting. */
const ABOUT_ONE_ANSWER: ReadonlySet<SignInOutcomeT> = new Set(['unverified', 'not_taken'])

type Phase = 'waiting' | 'answering' | 'over'
/** `answer`: the sha256 of the signed text handed over, while its result is awaited. */
type Rec = {
  card_id: string
  thread: string
  phase: Phase
  at: number
  answer?: string
  /** The card has gone out to the relay. */
  posted?: true
  /** The card ended with no code typed: if its login still waits, ONE replacement is owed. */
  redo?: true
  /** This card is that replacement: there is never a second. */
  again?: true
}

/** The record of a card that ended with no code typed into the login. */
const unused = (rec: Rec | Omit<Rec, 'at'>): Omit<Rec, 'at'> => ({
  ...rec,
  phase: 'over',
  ...(rec.again ? {} : { redo: true as const }),
})

export type SignInPrecheck =
  | { handled: false }
  | { handled: true; ok: false; code: ErrorCodeT; reason: string }
  | { handled: true; ok: true; choice: null; by: string }

type Tap = {
  card_id: string
  action: 'primary' | 'kill' | 'revise'
  choice?: number | undefined
  text?: string | undefined
  edited?: unknown
}

const isSignIn = (row: LedgerRow | undefined): row is LedgerRow =>
  !!row && dialogOf(row.binding)?.signin_url !== undefined

/** The one edit a sign-in card takes: its code field, as cleanSignInCode leaves it. */
function carriesCode(edited: unknown): boolean {
  const e = edited as { fields?: Array<{ key?: unknown; value?: unknown }>; body?: unknown } | undefined
  const f = e?.fields?.length === 1 && e.body === undefined ? e.fields[0] : undefined
  return f?.key === SIGNIN_CODE_FIELD && typeof f.value === 'string' && cleanSignInCode(f.value) === f.value
}

export class SignInCards {
  private appCan = false
  private appWroteAt = 0
  private appSaid = ''

  constructor(
    private readonly ctx: BridgeContext,
    private readonly deviceLabel: (deviceId: string) => string,
  ) {}

  setRelayFeatures(features: readonly string[]): void {
    this.appCan = features.includes(SIGNIN_CARD_FEATURE)
    this.appWroteAt = 0
  }

  /** The bridge stops: the file it kept saying "a phone can take a code" goes with it. */
  stop(): void {
    if (this.appWroteAt > 0) removeFile(this.path(SIGNIN_FILES.app))
  }

  /** The relay is gone: no phone can be shown a card, so the supervisor is told at once to start no login. */
  relayGone(): void {
    this.setRelayFeatures([])
    if (this.ctx.mode === 'live') this.tellSupervisor()
  }

  // ---- records and files ---------------------------------------------------------------------------------------

  private rec(id: string): Rec | undefined {
    const raw = this.ctx.store.kvGet(KEY + id)
    if (!raw) return undefined
    try {
      return JSON.parse(raw) as Rec
    } catch {
      return undefined
    }
  }
  private save(id: string, rec: Omit<Rec, 'at'>): void {
    this.ctx.store.kvSet(KEY + id, JSON.stringify({ ...rec, at: this.ctx.clock.now() }))
  }
  private all(): Array<[string, Rec]> {
    return this.ctx.store.kvKeys(KEY).flatMap((k) => {
      const rec = this.rec(k.slice(KEY.length))
      return rec ? [[k.slice(KEY.length), rec] as [string, Rec]] : []
    })
  }

  private path(name: string): string {
    return join(this.ctx.paths.home, name)
  }

  /** signin.json, read like untrusted text: a regular file, no link, capped, strict fields. */
  private read(): SignInFileT | null {
    const path = this.path(SIGNIN_FILES.state)
    try {
      if (!lstatSync(path).isFile()) return null
    } catch {
      return null
    }
    const buf = readRegularFile(path, SIGNIN_FILE_MAX_BYTES)
    return buf ? parseDialogFile(SignInFile, buf.toString('utf8')) : null
  }

  private fresh(file: SignInFileT | null): file is SignInFileT {
    return file !== null && Math.abs(this.ctx.clock.now() - Date.parse(file.at)) <= SIGNIN_STATE_FRESH_MS
  }

  /** What signin-app.json says besides its time, as text: a change is written at once. */
  private appSays(): string {
    let heard: number | undefined
    try {
      const v = JSON.parse(this.ctx.store.kvGet(LAST_OWNER_DEVICE_KEY) ?? 'null') as { at?: unknown } | null
      if (typeof v?.at === 'number' && Number.isFinite(v.at)) heard = v.at
    } catch {}
    const posted = this.all().find(([, r]) => r.posted && r.phase !== 'over')?.[0]
    return JSON.stringify({
      ...(heard === undefined ? {} : { owner_at: new Date(heard).toISOString() }),
      ...(posted === undefined ? {} : { posted }),
    })
  }

  private tellSupervisor(): void {
    const now = this.ctx.clock.now()
    try {
      if (!this.appCan) {
        if (this.appWroteAt !== -1) removeFile(this.path(SIGNIN_FILES.app))
        this.appWroteAt = -1
      } else {
        const said = this.appSays()
        const age = now - this.appWroteAt
        if (this.appWroteAt > 0 && said === this.appSaid && age >= 0 && age < APP_BEAT_MS) return
        writeFileAtomic(
          this.path(SIGNIN_FILES.app),
          `${JSON.stringify({ v: 1, at: new Date(now).toISOString(), ...JSON.parse(said) })}\n`,
          0o600,
        )
        this.appWroteAt = now
        this.appSaid = said
      }
    } catch (e) {
      this.ctx.log.warn('sign-in app file not written', { error: (e as Error).message })
    }
  }

  // ---- the look ------------------------------------------------------------------------------------------------

  /** One look. True while a card is open, so the caller keeps looking every second. */
  tick(): boolean {
    if (this.ctx.mode !== 'live') return false
    this.tellSupervisor()
    const file = this.read()
    const fresh = this.fresh(file)
    const now = this.ctx.clock.now()
    let open = false
    for (const [id, rec] of this.all()) {
      if (rec.phase === 'waiting') open = this.lookWaiting(id, rec, file) || open
      else if (rec.phase === 'answering') open = this.lookAnswering(id, rec, file) || open
      else if (now - rec.at > KEEP_MS) this.ctx.store.kvDelete(KEY + id)
    }
    const p = file?.prompt
    if (fresh && p && this.appCan) {
      const had = this.rec(p.id)
      if (!had || (had.phase === 'over' && had.redo)) {
        open = true
        this.mint(p, had !== undefined).catch((e) =>
          this.ctx.log.warn('sign-in card not made', { error: (e as Error).message }),
        )
      }
    }
    return open
  }

  private lookWaiting(id: string, rec: Rec, file: SignInFileT | null): boolean {
    // The ledger moved on without this record: the bridge stopped between taking the tap and handing it over
    const row = this.ctx.ledger.get(rec.card_id)
    if (row?.state === 'resolved') {
      this.end(row, false, NOT_HANDED_OVER, false)
      this.save(id, unused(rec))
      return true
    }
    const over = file?.last?.id === id && !ABOUT_ONE_ANSWER.has(file.last.outcome)
    // a stale or unreadable file proves nothing; the newest outcome, or a fresh file without this prompt, does
    if (!over && !(this.fresh(file) && file.prompt?.id !== id)) return true
    this.close(id, rec)
    return false
  }

  private lookAnswering(id: string, rec: Rec, file: SignInFileT | null): boolean {
    const last = file?.last?.id === id ? file.last : null
    // what was said about another answer (another program's file, or an earlier card's tap) says nothing about this one
    const outcome = last && (!ABOUT_ONE_ANSWER.has(last.outcome) || last.answer === rec.answer) ? last.outcome : null
    if (outcome) {
      this.finish(id, rec, outcome, this.takeBack(id))
      return false
    }
    if (this.ctx.clock.now() - rec.at < SIGNIN_RESULT_WAIT_MS) return true
    this.finish(id, rec, null, this.takeBack(id))
    return false
  }

  /** Removes the answer for this link if the supervisor never took it. True then: no code went anywhere. */
  private takeBack(id: string): boolean {
    const path = this.path(SIGNIN_FILES.answer)
    const buf = readRegularFile(path, SIGNIN_ANSWER_MAX_BYTES)
    const a = buf ? parseDialogFile(SignInAnswerFile, buf.toString('utf8')) : null
    if (a?.signin_id !== id) return false
    removeFile(path)
    return true
  }

  private async mint(p: SignInPromptT, again: boolean): Promise<void> {
    const { ctx } = this
    const now = ctx.clock.now()
    const thread = p.thread && ctx.config.thread(p.thread) ? p.thread : ctx.config.config.default_thread
    const card: CardT | null = composeSignInCard({
      card_id: newId('c'),
      prompt: p,
      thread_id: thread,
      thread_name: threadRef(ctx, thread).name,
      now,
    })
    if (!card) return
    assertFrameFits(cardCreateFrame(now, card))
    // the record first: a second look while this one is being sent finds it and makes nothing
    const rec = { card_id: card.id, thread, phase: 'waiting' as const, ...(again ? { again: true as const } : {}) }
    this.save(p.id, rec)
    ctx.ledger.create(card, 'bridge')
    try {
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
    } catch (e) {
      ctx.ledger.expire(card.id)
      // the next look tries again; a replacement that could not be sent was the one there is
      if (again) this.save(p.id, { ...rec, phase: 'over' })
      else this.ctx.store.kvDelete(KEY + p.id)
      throw e
    }
    // said only while the card still waits: it may have been answered or closed while the create was on its way
    const sent = this.rec(p.id)
    if (sent?.card_id === card.id && sent.phase === 'waiting') {
      this.save(p.id, { ...sent, posted: true })
      this.tellSupervisor()
    }
    ctx.expiry?.sync()
    emitEvent(ctx.log, DIALOG_CARD_POSTED_EVENT, { dialog_kind: 'login', thread_id: thread, card_id: card.id })
  }

  private send(frame: Extract<Frame, { type: 'card.update' }>): void {
    this.ctx.transport
      .sendDurable(frame)
      .catch((e) => this.ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }

  /** The login it was for is over or replaced and nobody answered. */
  private close(id: string, rec: Rec): void {
    const { ctx } = this
    const now = ctx.clock.now()
    if (ctx.ledger.get(rec.card_id)?.state === 'pending' && ctx.ledger.supersede(rec.card_id)) {
      ctx.expiry?.cancel(rec.card_id)
      this.send(
        cardUpdateFrame(now, {
          card_id: rec.card_id,
          state: 'superseded',
          result: { ok: true, text: SIGNIN_CLOSED_TEXT, at: new Date(now).toISOString(), ran: false },
          reason: 'dialog_gone',
        }),
      )
    }
    this.save(id, { ...rec, phase: 'over' })
  }

  private end(row: LedgerRow, ok: boolean, text: string, ran: boolean | 'unknown'): void {
    const { ctx } = this
    if (!ctx.ledger.finish(row.id, ok)) return
    this.send(
      cardUpdateFrame(ctx.clock.now(), {
        card_id: row.id,
        state: ok ? 'done' : 'failed',
        ...(row.resolution ? { resolution: row.resolution } : {}),
        result: { ok, text, at: new Date(ctx.clock.now()).toISOString(), ran },
      }),
    )
  }

  private finish(id: string, rec: Rec, outcome: SignInOutcomeT | null, untaken = false): void {
    const said: Record<SignInOutcomeT, [boolean, string, boolean | 'unknown']> = {
      signed_in: [true, SIGNIN_DONE_TEXT, true],
      wrong_code: [false, SIGNIN_WRONG_CODE_TEXT, false],
      unverified: [false, SIGNIN_UNVERIFIED_TEXT, false],
      not_taken: [false, SIGNIN_NOT_TAKEN_TEXT, false],
      ended: [false, SIGNIN_ENDED_TEXT, 'unknown'],
    }
    // an answer nobody took was not used, however its login ended
    const what = untaken && outcome !== 'signed_in' ? 'not_taken' : outcome
    const [ok, text, ran] = what ? said[what] : [false, SIGNIN_UNCONFIRMED_TEXT, 'unknown' as const]
    const row = this.ctx.ledger.get(rec.card_id)
    if (row) this.end(row, ok, text, ran)
    const noCodeWentIn = untaken || (outcome !== null && ABOUT_ONE_ANSWER.has(outcome))
    this.save(id, noCodeWentIn ? unused(rec) : { ...rec, phase: 'over' })
  }

  // ---- the owner's tap -----------------------------------------------------------------------------------------

  /** Before the ledger moves: only a Send carrying one clean code, for a login a fresh file does not show gone. */
  precheck(f: Tap, deviceId: string): SignInPrecheck {
    const row = this.ctx.ledger.get(f.card_id)
    if (!isSignIn(row)) return { handled: false }
    const by = this.deviceLabel(deviceId)
    if (row.state !== 'pending') return { handled: true, ok: true, choice: null, by }
    if (f.action !== 'primary' || f.choice !== undefined || f.text !== undefined || !carriesCode(f.edited))
      return { handled: true, ok: false, code: 'bad_frame', reason: 'Paste the code Claude shows you, then tap Send.' }
    const id = dialogOf(row.binding)?.dialog_id ?? ''
    const rec = this.rec(id)
    const file = this.read()
    if (rec?.phase !== 'waiting' || (this.fresh(file) && file.prompt?.id !== id)) {
      if (rec?.phase === 'waiting') this.close(id, rec)
      return { handled: true, ok: false, code: 'card_not_pending', reason: SIGNIN_CLOSED_TEXT }
    }
    return { handled: true, ok: true, choice: null, by }
  }

  /** The ledger accepted the Send. True when this card is a sign-in card. `raw` is the frame exactly as it arrived. */
  async onResolved(row: LedgerRow, raw: Record<string, unknown>): Promise<boolean> {
    if (!isSignIn(row)) return false
    const { ctx } = this
    const d = dialogOf(row.binding)
    const rec = d ? this.rec(d.dialog_id) : undefined
    const failed = (why: string) => {
      ctx.log.warn('sign-in answer not written', { why })
      this.end(row, false, NOT_HANDED_OVER, false)
      if (d && rec) this.save(d.dialog_id, unused(rec))
      return true
    }
    if (!d?.signin_url || !rec) return failed('no record of the card')
    const proof = buildDialogProof(raw, row.binding)
    if (!proof) return failed('the tap is not signed')
    // "answering" before the file: a stop in between must never read as "nothing happened" while the code goes in
    this.save(d.dialog_id, { ...rec, phase: 'answering', answer: sha256Hex(proof.signed) })
    const parsed = SignInAnswerFile.safeParse({
      v: 1,
      signin_id: d.dialog_id,
      at: new Date(ctx.clock.now()).toISOString(),
      proof,
    })
    if (!parsed.success) return failed('the answer does not fit')
    // the supervisor's own check, made here first: an answer that would not pass is not handed over
    const verdict = await verifySignInAnswer(parsed.data, {
      pinnedKey: (id) => ctx.devices.pinnedKey(id),
      nowMs: ctx.clock.now(),
      prompt: { id: d.dialog_id, url: d.signin_url, thread: null, retry: false, expires_at: d.expires_at },
    })
    if (!verdict.ok) return failed(verdict.why)
    try {
      const text = JSON.stringify(parsed.data)
      if (Buffer.byteLength(text) > SIGNIN_ANSWER_MAX_BYTES) throw new Error('answer too large')
      // there is one answer file: an earlier card's answer that nobody took is taken back before this one replaces it
      for (const [id, r] of this.all())
        if (id !== d.dialog_id && r.phase === 'answering' && this.takeBack(id)) this.finish(id, r, null, true)
      writeFileAtomic(this.path(SIGNIN_FILES.answer), text, 0o600)
    } catch (e) {
      return failed((e as Error).message)
    }
    emitEvent(ctx.log, DIALOG_CARD_ANSWERED_EVENT, {
      dialog_kind: 'login',
      thread_id: rec.thread,
      card_id: row.id,
      choice: null,
    })
    return true
  }

  /** The card ran out of time. True when it is a sign-in card: there is no thread line for it. */
  onCardExpired(row: LedgerRow): boolean {
    if (!isSignIn(row)) return false
    const id = dialogOf(row.binding)?.dialog_id ?? ''
    const rec = this.rec(id)
    if (rec?.phase !== 'waiting' || rec.card_id !== row.id) return true
    const early = Date.parse(row.expires_at) - this.ctx.clock.now() > EARLY_MS
    this.save(id, early ? unused(rec) : { ...rec, phase: 'over' })
    return true
  }
}
