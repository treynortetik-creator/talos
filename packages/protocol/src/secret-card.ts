// The private card for a password or key (#2464): the owner types a value into a hidden field on a card, the device seals it to a
// public key that only the Mac holds for that one card, and the Mac writes it to one file. The agent never sees the value.
//
//   - The bridge makes a fresh P-256 key pair for each card. The public half rides in the card's payload; the private half lives in
//     the bridge's memory and is dropped when the card is answered, ends, or the bridge restarts.
//   - `secret.give` is signed by the owner's device. The signature covers the card id, the real name, the agent, the public key used
//     and the sealed text, so the Mac refuses a frame whose parts differ from what it sent out (a relay that swapped the key shows).
//   - It is an ephemeral request (`secret.result` answers it to the asking socket only): the relay passes it on and keeps nothing, and the
//     page never queues it: with no connection the value stays in the field.
//   - The seal is the method of push-rich.ts (ECDH P-256, HKDF-SHA256, AES-256-GCM) in the other direction, with its own info string and
//     an AAD that names the card, the name and the agent, so a seal cannot be lifted onto another card.
//   - Nothing here puts the value in an error, a log line or a thrown object: a failure is a fixed word.
import { z } from 'zod'
import { RawP256 } from './act-device.ts'
import { b64urlDecode, b64urlEncode, utf8 } from './encoding.ts'
import { frame, ownerFrame } from './frame-base.ts'
import { CardId, IsoTs, ThreadId, Ulid } from './ids.ts'
import { importRawP256 } from './push-rich.ts'

const subtle = () => globalThis.crypto.subtle

/** In the relay's `ready` (the page and the Mac read it there): this relay carries `secret.give` and `secret.result`. The page lists it in its own hello when it draws the card. */
export const SECRET_CARD_FEATURE = 'secret-card/1'

/**
 * In `ready.features`: this relay passes `secret.keys` with op `new` (a key the owner pasted, which no agent asked for). Whether the
 * connected Mac takes it is `WorkersStatus.save_key`: an older one of either refuses the whole frame, so the page offers it only with both.
 */
export const SECRET_NEW_FEATURE = 'secret-new/1'

/** The real name the key is kept under, as a shell variable: Talos chooses the path from it, the agent never names a file. */
export const SecretName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)
/** The most bytes of a value (a pasted key or certificate is far smaller). */
export const SECRET_VALUE_MAX_BYTES = 8192
/** What the card shows of the agent's words: one line each. */
export const SECRET_PLAIN_NAME_MAX = 40
export const SECRET_REASON_MAX = 120
/** A card lasts one day; at most this many are open at once per agent. */
export const SECRET_CARD_LIFETIME_MS = 86_400_000
export const SECRET_CARDS_OPEN_MAX = 3
/** One tool call waits this long for the owner before it says "still waiting": the card stays open and the answer comes as a note. A thread session's hub call waits longer. */
export const SECRET_TOOL_WAIT_MS = 20_000
/** The app empties the field after this long. */
export const SECRET_FIELD_IDLE_MS = 5 * 60_000

/** The words the owner reads, in one place (card, field, Settings). */
export const SECRET_WORDING = {
  kept: 'Kept on this Mac. {agent} can read it to use it.',
  never: 'Never enter your Mac, Apple, bank or Talos password here.',
  save: 'Save',
  decline: 'No thanks',
  where: 'Where exactly?',
  replaces: 'Replaces the one saved on {date}.',
  saved: 'Saved: {name}',
  declined: 'Not given',
  notificationTitle: 'Your agent needs something from you',
  offline: "Your Mac isn't reachable right now. Your entry is still here; try Save again when it is.",
  restarted: 'Talos restarted. Your agent can ask again.',
  tooLong: 'That is longer than 8 KB, the most Talos keeps. Nothing was saved.',
  clear: 'Clear',
  closed: 'This field is no longer open, so nothing was saved.',
  emptied: 'Emptied to keep it private. Paste it again.',
  replaceAgain: 'Open Replace again.',
  deleteNote: "This doesn't cancel the key itself. Do that at the service it came from.",
  failedUnchanged: 'The old value is unchanged.',
} as const

/** The private half stays in the Mac's memory; this is its public half, as a raw point. */
export type SecretKeyPair = { pub: string; privateKey: CryptoKey }

export async function newSecretKeyPair(): Promise<SecretKeyPair> {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const pub = b64urlEncode(new Uint8Array(await subtle().exportKey('raw', pair.publicKey)))
  return { pub, privateKey: pair.privateKey }
}

/** What the bridge puts in the card's payload (and so in its hash): the key to seal to, and the Talos-written facts the page draws. */
export const SecretCardPayload = z.strictObject({
  v: z.literal(1),
  pub: RawP256,
  /** The real name, WEATHER_API_KEY. */
  name: SecretName,
  /** Who gets the key, as the owner knows it ("General"). */
  agent: z.string().min(1).max(80),
  /** The agent's folder name under keys/: kept so Settings can replace the right file. */
  agent_key: z.string().min(1).max(80),
  /** The file the value goes to, shown under "Where exactly?". Talos writes it. */
  path: z.string().min(1).max(500),
  /** When a key of this name already exists: its date (ISO), for "Replaces the one saved on ...". */
  replaces: IsoTs.optional(),
})
export type SecretCardPayloadT = z.infer<typeof SecretCardPayload>

export const SecretSeal = z.strictObject({
  v: z.literal(1),
  epk: RawP256,
  iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  ct: z.string().regex(/^[A-Za-z0-9_-]{22,12000}$/),
})
export type SecretSealT = z.infer<typeof SecretSeal>

/** The owner's device hands over the sealed value for one card. Signed by the device: every field below is covered. */
export const SecretGiveFrame = ownerFrame('secret.give', {
  request_id: Ulid,
  card_id: CardId,
  name: SecretName,
  agent: z.string().min(1).max(80),
  /** The public key the page sealed to: the Mac refuses when it is not the one it put in the card. */
  pub: RawP256,
  sealed: SecretSeal,
})

/** The Mac's answer to the asking socket: fixed words only, never the value or anything about it. */
export const SecretResultFrame = frame('secret.result', {
  request_id: Ulid,
  card_id: CardId,
  state: z.enum(['saved', 'refused']),
  text: z.string().max(300),
})

/** One saved key in Settings: words and a date, never the value. */
export const SecretKeyRow = z.strictObject({
  name: SecretName,
  /** Who it was given to, as the owner knows them. */
  agent: z.string().min(1).max(80),
  agent_key: z.string().min(1).max(80),
  /** The plain name the owner saw on the card ("Weather key"). */
  label: z.string().max(SECRET_PLAIN_NAME_MAX),
  reason: z.string().max(SECRET_REASON_MAX).optional(),
  saved_at: IsoTs,
  /** The file, for "Where exactly?". */
  path: z.string().max(500),
})
export type SecretKeyRowT = z.infer<typeof SecretKeyRow>

/**
 * Settings -> Saved keys: the list, a fresh private field to replace one (`prepare`), and Delete. `new` is a fresh private field for a key
 * the owner pasted in the chat `thread_id` and calls `label`: the Mac chooses the agent, the real name and the file. Signed by the owner's device.
 */
export const SecretKeysFrame = ownerFrame('secret.keys', {
  request_id: Ulid,
  op: z.enum(['list', 'prepare', 'delete', 'new']),
  agent_key: z.string().min(1).max(80).optional(),
  name: SecretName.optional(),
  thread_id: ThreadId.optional(),
  label: z.string().min(1).max(SECRET_PLAIN_NAME_MAX).optional(),
})

/** The Mac's answer. `prepared` is what the page needs to seal a replacement: a one-time card id and its public key. Never a value. */
export const SecretKeysResultFrame = frame('secret.keys_result', {
  request_id: Ulid,
  ok: z.boolean(),
  text: z.string().max(300).optional(),
  keys: z.array(SecretKeyRow).max(200).optional(),
  prepared: z
    .strictObject({
      card_id: CardId,
      pub: RawP256,
      name: SecretName,
      agent: z.string().min(1).max(80),
      path: z.string().max(500),
    })
    .optional(),
})

const INFO = 'talos-secret/v1 aes-256-gcm'
export const secretAad = (a: { cardId: string; name: string; agent: string }): string =>
  `talos-secret/v1|${a.cardId}|${a.name}|${a.agent}`

async function secretKey(secret: ArrayBuffer, epkRaw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveKey'])
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: epkRaw, info: utf8(INFO) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** The device's side. Throws a fixed message (never the value) on a bad key or an over-long value. */
export async function sealSecret(args: {
  pub: string
  cardId: string
  name: string
  agent: string
  value: string
}): Promise<SecretSealT> {
  const bytes = utf8(args.value)
  if (bytes.length === 0 || bytes.length > SECRET_VALUE_MAX_BYTES) throw new Error('secret value size')
  const peer = await importRawP256(args.pub, 'ecdh')
  const eph = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const epkRaw = new Uint8Array(await subtle().exportKey('raw', eph.publicKey))
  const key = await secretKey(await subtle().deriveBits({ name: 'ECDH', public: peer }, eph.privateKey, 256), epkRaw)
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const aad = utf8(secretAad(args))
  const ct = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, bytes),
  )
  return { v: 1, epk: b64urlEncode(epkRaw), iv: b64urlEncode(iv), ct: b64urlEncode(ct) }
}

/**
 * The Mac's side. Null on any failure, with no reason: a wrong key, a seal made for another card, a changed byte. Nothing is thrown, so
 * nothing about the value can ride in an exception.
 */
export async function openSecret(args: {
  sealed: unknown
  privateKey: CryptoKey
  cardId: string
  name: string
  agent: string
}): Promise<string | null> {
  try {
    const env = SecretSeal.parse(args.sealed)
    const epk = await importRawP256(env.epk, 'ecdh')
    const key = await secretKey(
      await subtle().deriveBits({ name: 'ECDH', public: epk }, args.privateKey, 256),
      b64urlDecode(env.epk),
    )
    const pt = await subtle().decrypt(
      { name: 'AES-GCM', iv: b64urlDecode(env.iv), additionalData: utf8(secretAad(args)), tagLength: 128 },
      key,
      b64urlDecode(env.ct),
    )
    if (pt.byteLength === 0 || pt.byteLength > SECRET_VALUE_MAX_BYTES) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(pt)
  } catch {
    return null
  }
}

/** A paste brings a line end along: remove only that, once, and nothing else (a trailing space is part of the value). */
export function trimPastedLineEnd(value: string): string {
  return value.replace(/\r?\n$|\r$/, '')
}

/** Characters that are no part of a line of words: controls, invisible marks and the ones that flip the reading direction. */
const hidden = (c: number): boolean =>
  c < 32 ||
  (c >= 0x7f && c <= 0x9f) ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x2028 && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069)

/** A name from the agent's plain words: one line, no hidden characters, cut to a limit. Null when nothing is left. */
export function secretLine(s: unknown, max: number): string | null {
  if (typeof s !== 'string') return null
  const spaced = Array.from(s, (ch) => (hidden(ch.codePointAt(0) ?? 0) ? ' ' : ch)).join('')
  const one = spaced.replace(/\s+/g, ' ').trim()
  return one ? Array.from(one).slice(0, max).join('') : null
}

/** The real name for a key the owner named in plain words: "OpenAI key" is OPENAI_KEY. Always a valid SecretName. */
export function secretNameFrom(label: string): string {
  const plain = label
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
  return (/^[A-Z]/.test(plain) ? plain : `KEY_${plain}`).slice(0, 64).replace(/_$/, '')
}
