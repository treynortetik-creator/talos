// A new Mac without the old Mac's key asks to take over the agent. It signs its request with a key it just made; the owner signs in with a
// passkey in a browser on that Mac; then a connected device says yes, with a passkey again. The relay's half is apps/relay/src/auth/new-mac.ts.
import { z } from 'zod'
import { b64urlEncode, utf8 } from './encoding.ts'
import { CLOSE_MOVED } from './errors.ts'
import { sha256 } from './hash.ts'
import type { RouteDef } from './http.ts'
import { DeviceId, IsoTs } from './ids.ts'
import { INVISIBLE_OR_BIDI } from './invisible-chars.ts'
import { JwkP256 } from './models.ts'
import { PGP_EVEN_WORDS, PGP_ODD_WORDS } from './pgp-words.ts'

/** From the start on the new Mac to the answer: after this the request is over. */
export const NEW_MAC_TTL_MS = 10 * 60_000
export const NEW_MAC_SKEW_S = 120
/** The page the new Mac opens in its browser: `/new-mac#<id>.<public key>`. */
export const NEW_MAC_PATH = '/new-mac'

const Id = z.string().regex(/^[A-Za-z0-9_-]{22}$/)
const PubKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const Words = z.array(z.string()).length(4)

export const newMacPage = (id: string, pubkey: string): string => `${NEW_MAC_PATH}#${id}.${pubkey}`
export function parseNewMacPage(hash: string): { id: string; pubkey: string } | null {
  const [id, pubkey, more] = hash.replace(/^#/, '').split('.')
  return more === undefined && Id.safeParse(id).success && PubKey.safeParse(pubkey).success
    ? { id: id as string, pubkey: pubkey as string }
    : null
}

/**
 * The four words. The relay picks `nonce` only after it has the key, so nobody can search offline for a key whose words match the ones on
 * the owner's screen. The new Mac works them out from its OWN key: a request with any other key shows other words on the devices.
 */
export function newMacWords(a: { id: string; nonce: string; pubkey: string }): [string, string, string, string] {
  const h = sha256(utf8(`talos-new-mac-words/1\n${a.id}\n${a.nonce}\n${a.pubkey}`))
  const w = (i: number) => (i % 2 === 0 ? PGP_EVEN_WORDS : PGP_ODD_WORDS)[h[i] as number] as string
  return [w(0), w(1), w(2), w(3)]
}

/** A computer's name as the devices show it: no invisible or direction-changing characters, 40 characters at most. */
export function newMacName(raw: string): string {
  const clean = raw.replace(new RegExp(INVISIBLE_OR_BIDI.source, 'gu'), ' ').replace(/\s+/g, ' ').trim()
  return Array.from(clean).slice(0, 40).join('').trim() || 'Mac'
}

/** Where the agent went, for the old Mac: when, and what the new one calls itself. */
export type MovedTo = { at: string; name: string }
/** The close reason for a Mac that proved it held the key a move ended. A close reason has 123 bytes at most, so a long name is cut. */
export function closeMoved(m: { at: number; name: string }): string {
  let name = Array.from(newMacName(m.name))
  while (utf8(name.join('')).length > 80) name = name.slice(0, -1)
  return `${CLOSE_MOVED} ${new Date(m.at).toISOString()} ${name.join('')}`
}
/** Reads it back: null for any other reason, and nothing but `moved` from a server that does not know more. */
export function readCloseMoved(reason: string | undefined): Partial<MovedTo> | null {
  if (reason === CLOSE_MOVED) return {}
  const m = /^moved (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) (\S.*)$/s.exec(reason ?? '')
  return m && Number.isFinite(Date.parse(m[1] as string))
    ? { at: m[1] as string, name: newMacName(m[2] as string) }
    : null
}

export type NewMacSigned = { host: string; pubkey: string; ts: number; id: string; name: string }
/** What the new Mac signs with its new key. `id` is empty for a new request and names the request when it asks how it stands. */
export const newMacSigString = (r: NewMacSigned): string =>
  `talos-new-mac/1\n${JSON.stringify([r.host, r.pubkey, r.ts, r.id, r.name])}`

/** What the answering device signs with its device key (device-proof.ts, `code_id` slot): a yes to this request and this key only. */
export const newMacProofId = (id: string, pubkey: string): string =>
  `new-mac:${id}:${b64urlEncode(sha256(utf8(pubkey)))}`

export const NEW_MAC_STATES = ['new', 'asking', 'yes', 'no', 'expired'] as const
export type NewMacState = (typeof NEW_MAC_STATES)[number]
export const NEW_MAC_REFUSALS = [
  'invalid',
  'wrong_host',
  'no_mac', // this relay has no Mac yet: an invite is the way
  'fixed_key', // BRIDGE_PUBKEY_FORCE: whoever runs the server set the key by hand
  'gone',
] as const

/** The one request that waits for an answer, and the last move, as a connected device reads them. */
export const NewMacStatus = z.object({
  asking: z
    .object({
      id: Id,
      name: z.string(),
      asked_at: IsoTs,
      expires_at: IsoTs,
      /** Absent for the Mac app's window: an agent can see and click there, so it neither shows the words nor answers. */
      pubkey: PubKey.optional(),
      words: Words.optional(),
    })
    .nullable(),
  moved: z.object({ at: IsoTs, name: z.string(), by: z.string(), here: z.boolean() }).nullable(),
})
export type NewMacStatusT = z.infer<typeof NewMacStatus>

/** The devices the new Mac trusts from its first start on: those paired at the relay when it took over. More than this many are not sent. */
export const NEW_MAC_DEVICES_MAX = 100
export const NewMacDevice = z.object({ id: DeviceId, name: z.string(), pubkey_jwk: JwkP256 })
export type NewMacDeviceT = z.infer<typeof NewMacDevice>

const Opaque = z.record(z.string(), z.unknown())
const Named = z.object({ id: Id, pubkey: PubKey })

export const newMacRouteDefs = {
  newMacAsk: {
    id: 'newMacAsk',
    method: 'POST',
    path: '/bridge/new-mac',
    auth: 'new-mac',
    owner: 'WP2',
    req: z.object({
      v: z.literal(1),
      host: z.string().min(1).max(260),
      pubkey: PubKey,
      name: z.string().max(200),
      ts: z.number().int(),
      id: z.union([Id, z.literal('')]),
      sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    }),
    res: z.union([
      z.object({
        ok: z.literal(true),
        id: z.string(),
        nonce: z.string(),
        state: z.enum(NEW_MAC_STATES),
        expires_at: IsoTs,
        /** The owner signed in on the new Mac, but no connected device is left that could answer. */
        no_device: z.literal(true).optional(),
        /** With `yes` only, and only to the key that is the Mac's now. */
        devices: z.array(NewMacDevice).max(NEW_MAC_DEVICES_MAX).optional(),
      }),
      z.object({ ok: z.literal(false), reason: z.enum(NEW_MAC_REFUSALS) }),
    ]),
    note: 'unsigned by any trusted key, rate limited; sig = Ed25519 by pubkey (newMacSigString). An empty id starts a request nobody sees until the owner signs in on that Mac; with an id it only says how that request stands. After the yes the answer names the paired devices, so that the new Mac trusts them too.',
  },
  newMacSignInOptions: {
    id: 'newMacSignInOptions',
    method: 'POST',
    path: '/api/auth/new-mac/options',
    auth: 'none',
    owner: 'WP2',
    req: Named,
    res: z.object({ options: Opaque, name: z.string() }),
    note: 'the passkey challenge for the owner signing in on the new Mac; it fits this one request. The page shows no words: only Talos on the new Mac does',
  },
  newMacSignIn: {
    id: 'newMacSignIn',
    method: 'POST',
    path: '/api/auth/new-mac/verify',
    auth: 'none',
    owner: 'WP2',
    req: Named.extend({ response: Opaque }),
    res: z.object({ ok: z.literal(true) }),
    note: 'makes the request visible to the connected devices; signs nobody in and sets no cookie',
  },
  newMacStatus: {
    id: 'newMacStatus',
    method: 'GET',
    path: '/api/new-mac',
    auth: 'session',
    owner: 'WP2',
    res: NewMacStatus,
  },
  newMacAnswerOptions: {
    id: 'newMacAnswerOptions',
    method: 'POST',
    path: '/api/new-mac/options',
    auth: 'session',
    owner: 'WP2',
    req: z.object({ id: Id }),
    res: Opaque,
    note: 'the passkey challenge for a yes; it fits this request and this session',
  },
  newMacAnswer: {
    id: 'newMacAnswer',
    method: 'POST',
    path: '/api/new-mac/answer',
    auth: 'session',
    owner: 'WP2',
    req: z.discriminatedUnion('yes', [
      z.object({ id: Id, yes: z.literal(false) }),
      z.object({ id: Id, yes: z.literal(true), response: Opaque, sig: z.string().length(86) }),
    ]),
    res: z.object({ ok: z.literal(true) }),
    note: 'a yes needs the passkey now and the device key (newMacProofId); it swaps the Mac key in one transaction and the old key stops at once',
  },
} as const satisfies Record<string, RouteDef>
