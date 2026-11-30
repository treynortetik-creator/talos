// A Claude sign-in on the phone (docs/OPTION-C.md "Signing in from the phone"). A thread session is signed out; the supervisor
// runs the login and publishes its link in `signin.json`; the bridge raises a `kind:'dialog'` card of dialog kind `login` that
// carries the link and one editable field for the code. The owner's Send is an ordinary edited `card.resolve`, so the code is
// inside what his device signed. The bridge hands that proof to the supervisor in `signin-answer.json`, and the supervisor
// checks it (verifySignInAnswer) before the code goes into the login. The agent is never told.
import { z } from 'zod'
import { payloadHash } from './canonical.ts'
import { applyCardEdits } from './card-edits.ts'
import { type DialogCardPayloadT, dialogVisibleText } from './dialog-card.ts'
import { DIALOG_PROOF_MAX_AGE_MS, DIALOG_PROOF_MAX_FUTURE_MS, DialogId, DialogProof } from './dialog-files.ts'
import { sha256Hex } from './hash.ts'
import { IsoTs, ThreadId } from './ids.ts'
import { bindingFrom, type CardBinding, type CardT, type JwkP256T } from './models.ts'
import { deviceIdFromJwk, verifyOwnerSignedString } from './owner-sig.ts'
import { cleanSignInCode, SIGNIN_URL_MAX, signInUrlAllowed } from './signin-rules.ts'

export const SIGNIN_CODE_FIELD = 'code'

/** Files in `$TALOS_APP_HOME`. The sign-in is the whole computer's, so they are not in a thread's folder. */
export const SIGNIN_FILES = {
  /** The supervisor writes: the login waiting for a code, or how the last one ended. */
  state: 'signin.json',
  /** The bridge writes, the supervisor takes by rename: the owner's signed Send. */
  answer: 'signin-answer.json',
  /** The bridge writes while the app it talks through can draw the code box. */
  app: 'signin-app.json',
} as const

/** The supervisor rewrites signin.json at every look (about a second) while a login waits; older than this proves nothing. */
export const SIGNIN_STATE_FRESH_MS = 15_000
/** The bridge rewrites signin-app.json every few seconds; older than this, nobody can take the code on a phone. */
export const SIGNIN_APP_FRESH_MS = 30_000
export const SIGNIN_FILE_MAX_BYTES = 8192
export const SIGNIN_ANSWER_MAX_BYTES = 32 * 1024
/** How long after a Send the bridge waits to hear what came of the code. */
export const SIGNIN_RESULT_WAIT_MS = 120_000

export const SIGNIN_SENDING_TEXT = 'Sending the code to your computer…'
export const SIGNIN_DONE_TEXT = 'Signed in. The session that was waiting is starting again.'
export const SIGNIN_WRONG_CODE_TEXT = "Claude didn't take that code. A new card with a new link is on its way."
export const SIGNIN_UNVERIFIED_TEXT = "Your computer couldn't check that this was your tap, so the code was not used."
export const SIGNIN_NOT_TAKEN_TEXT = "The sign-in wasn't waiting for a code any more, so it was not used."
export const SIGNIN_ENDED_TEXT = 'The sign-in ended before you were signed in. A new card comes if it is still needed.'
export const SIGNIN_UNCONFIRMED_TEXT = "Your computer didn't say whether the code worked. Check the thread."
export const SIGNIN_CLOSED_TEXT = 'This sign-in is over. Nothing is waiting for a code on this card.'
export const SIGNIN_FOOTNOTE = 'The code goes only to Claude on your computer.'
const BODY =
  'Open the link, sign in, then copy the code Claude shows you. Paste it below and tap Send. If there is no box, reload the app.'
const RETRY = "That code didn't work. Use this new link."

export const SignInPrompt = z.strictObject({
  /** One per link: a new login (after a wrong code, or after a restart) is a new id, so an old tap applies to nothing. */
  id: DialogId,
  url: z.string().max(SIGNIN_URL_MAX).refine(signInUrlAllowed, 'not a Claude sign-in link'),
  /** The first signed-out thread, or null (the card then goes to the default thread). */
  thread: ThreadId.nullable(),
  /** The code before this one was refused. */
  retry: z.boolean(),
  expires_at: IsoTs,
})
export type SignInPromptT = z.infer<typeof SignInPrompt>

export const SIGNIN_OUTCOMES = ['signed_in', 'wrong_code', 'unverified', 'not_taken', 'ended'] as const
export type SignInOutcomeT = (typeof SIGNIN_OUTCOMES)[number]

/** signin.json. `last` says what came of the newest prompt that was answered or is over. */
export const SignInFile = z.strictObject({
  v: z.literal(1),
  at: IsoTs,
  prompt: SignInPrompt.optional(),
  last: z
    .strictObject({
      id: DialogId,
      outcome: z.enum(SIGNIN_OUTCOMES),
      /** With `unverified` or `not_taken`: the sha256 of that answer's signed text, so it is never read as being about another one. */
      answer: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    })
    .optional(),
})
export type SignInFileT = z.infer<typeof SignInFile>

/** signin-answer.json. The code is only inside `proof.signed`, the text the owner's device signed. */
export const SignInAnswerFile = z.strictObject({
  v: z.literal(1),
  signin_id: DialogId,
  at: IsoTs,
  proof: DialogProof.extend({ signed: z.string().min(1).max(8192) }),
})
export type SignInAnswerFileT = z.infer<typeof SignInAnswerFile>

/**
 * signin-app.json. `owner_at` is when the bridge last received a signed message from the owner. `posted` is the id of the link
 * whose card has gone out and is not over.
 */
export const SignInAppFile = z.strictObject({
  v: z.literal(1),
  at: IsoTs,
  owner_at: IsoTs.optional(),
  posted: DialogId.optional(),
})

const cut60 = (text: string): string => {
  const n = [...text]
  return n.length > 60 ? `${n.slice(0, 60).join('')}…` : n.join('')
}

export const signInTitle = (threadName: string): string =>
  `Claude needs you to sign in on ${cut60(dialogVisibleText(threadName).trim() || 'a thread')}`

/** The pending card for a waiting login, or null when its time has passed. */
export function composeSignInCard(input: {
  card_id: string
  prompt: SignInPromptT
  thread_id: string
  thread_name: string
  now: number
}): CardT | null {
  const p = input.prompt
  if (!(Date.parse(p.expires_at) > input.now)) return null
  const payload: DialogCardPayloadT = {
    dialog_id: p.id,
    thread: input.thread_id,
    dialog_kind: 'login',
    subject: null,
    options: [],
    signin_url: p.url,
    expires_at: p.expires_at,
  }
  const title = signInTitle(input.thread_name)
  const card: CardT = {
    id: input.card_id,
    thread_id: input.thread_id,
    kind: 'dialog',
    title,
    summary: 'A thread session is waiting for you to sign in to Claude.',
    destination: [],
    body: p.retry ? `${RETRY} ${BODY}` : BODY,
    body_format: 'plain',
    fields: [{ key: SIGNIN_CODE_FIELD, label: 'Sign-in code', value: '', editable: true, multiline: false }],
    attachments: [],
    primary_label: 'Send',
    kill_label: '',
    allow_edit: true,
    allow_revise: false,
    risk: 'low',
    origin: 'background',
    payload,
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending',
    created_at: new Date(input.now).toISOString(),
    expires_at: p.expires_at,
  }
  card.payload_hash = payloadHash(bindingFrom(card))
  return card
}

export type SignInVerifyEnv = {
  /** The key of a device paired and not revoked in devices.json. */
  pinnedKey(deviceId: string): JwkP256T | undefined
  nowMs: number
  /** The login waiting now, as the supervisor itself published it. */
  prompt: SignInPromptT
}

export type SignInVerdict = { ok: true; code: string; device_id: string } | { ok: false; why: string }

const no = (why: string): SignInVerdict => ({ ok: false, why })
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The supervisor's check of signin-answer.json before the code goes in: a paired device signed an edited Send of the card that
 * carries THIS prompt's id and link, recently, and the code is that edit. Never throws, and `why` never holds the code.
 */
export async function verifySignInAnswer(input: unknown, env: SignInVerifyEnv): Promise<SignInVerdict> {
  try {
    const parsed = SignInAnswerFile.safeParse(input)
    if (!parsed.success) return no('not a sign-in answer')
    const { proof, signin_id } = parsed.data
    if (signin_id !== env.prompt.id) return no('not the sign-in waiting now')
    const key = env.pinnedKey(proof.device_id)
    if (!key) return no('device is not paired')
    if ((await deviceIdFromJwk(key)) !== proof.device_id) return no('the pinned key is not that device')
    if (!(await verifyOwnerSignedString(proof.signed, proof.osig, proof.device_id, key)))
      return no('signature does not verify')
    const signed: unknown = JSON.parse(proof.signed)
    if (!isObject(signed) || signed.type !== 'card.resolve' || signed.action !== 'primary')
      return no('not a primary card.resolve')
    if (signed.device_id !== proof.device_id) return no('signed by another device than the proof names')
    const ts = typeof signed.ts === 'string' ? Date.parse(signed.ts) : Number.NaN
    if (!Number.isFinite(ts) || env.nowMs - ts > DIALOG_PROOF_MAX_AGE_MS || ts - env.nowMs > DIALOG_PROOF_MAX_FUTURE_MS)
      return no('the tap is too old or from the future')
    if (`sha256:${sha256Hex(proof.binding)}` !== signed.payload_hash)
      return no('binding is not the card that was signed')
    const binding: unknown = JSON.parse(proof.binding)
    if (!isObject(binding) || binding.kind !== 'dialog' || binding.id !== signed.card_id)
      return no('binding is not this card')
    const p = binding.payload
    if (!isObject(p) || p.dialog_kind !== 'login' || p.thread !== binding.thread_id) return no('not a sign-in card')
    if (p.dialog_id !== env.prompt.id || p.signin_url !== env.prompt.url)
      return no('the card is not the sign-in waiting now')
    const edited = signed.edited
    if (!isObject(edited) || edited.body !== undefined || !Array.isArray(edited.fields) || edited.fields.length !== 1)
      return no('the tap does not carry one code')
    const field: unknown = edited.fields[0]
    if (!isObject(field) || field.key !== SIGNIN_CODE_FIELD || typeof field.value !== 'string')
      return no('the tap does not carry one code')
    if (!Array.isArray(binding.fields)) return no('binding has no fields')
    const wanted = payloadHash(
      applyCardEdits(binding as unknown as CardBinding, { fields: [{ key: SIGNIN_CODE_FIELD, value: field.value }] }),
    )
    if (signed.edited_hash !== wanted) return no('edited_hash does not match the code')
    if (cleanSignInCode(field.value) !== field.value) return no('not a sign-in code')
    return { ok: true, code: field.value, device_id: proof.device_id }
  } catch {
    // the text of a parse error can quote the signed frame, which holds the code
    return no('unreadable')
  }
}
