// The act-device certificate: how a phone approves any card straight from its notification.
//
// The phone makes ONE signing key inside its Secure Enclave and the device key (the one the Mac pinned at enrollment)
// signs its public half, once. There is no expiry and no rotation: revoking the device is the off switch, because both
// the relay and the Mac verify the certificate under a device key that is pinned and not revoked.
//
//   certificate  an owner frame (`signOwnerFrame`): {v, type:"native.act_device", device_id, act_pub, ts, nonce, osig}.
//                It travels and is stored as the exact JSON string, so nobody re-serializes what was signed.
//   tap          `native.act` with that string in `cert`; `asig` is then the certified key over
//                "talos-act-card/v1\n" + device_id + "\n" + id + "\n" + ts + "\n" + grant.osig + "\n" + cert.osig + "\n" + body
//                where `body` names the card, the hash of what it holds, and the action (Approve only).
//
// A verifier cannot prove a key lives in a Secure Enclave; the certificate only says the device key vouched for it.
import { z } from 'zod'
import { cardWords } from './card-words.ts'
import { CLI_FIELD_KEY } from './config-propose.ts'
import { b64urlEncode } from './encoding.ts'
import { DeviceId, IsoTs } from './ids.ts'
import type { JwkP256T } from './models.ts'
import { PAGE_SHARE_PAYLOAD_KEY } from './org-pages.ts'
import { signOwnerFrame, verifyOwnerFrame } from './owner-sig.ts'
import { type PermissionAllowView, permissionCardAllowsPrimary } from './permission.ts'
import { permissionOpensOf } from './permission-opens.ts'

/** An uncompressed P-256 point (0x04 || X || Y), 65 bytes, as 87 base64url characters. */
export const RawP256 = z.string().regex(/^[A-Za-z0-9_-]{87}$/)

/** `hello.client.features` entry: this Mac verifies a `native.act` that carries a `cert`. */
export const NATIVE_ACT_DEVICE_FEATURE = 'native_act_device/1'
export const ACT_CARD_DOMAIN = 'talos-act-card/v1'
export const ACT_CERT_MAX_CHARS = 2048

export const ActDeviceCert = z.strictObject({
  v: z.literal(1),
  type: z.literal('native.act_device'),
  device_id: DeviceId,
  act_pub: RawP256,
  /** When it was signed. The relay wants it fresh when the certificate is handed in; it never expires. */
  ts: IsoTs,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  osig: z.string().length(86),
})
export type ActDeviceCertT = z.infer<typeof ActDeviceCert>

/** `raw` is the parsed JSON as received (never a zod copy): the signature is checked over exactly those fields. */
export async function checkActCert(
  raw: unknown,
  devicePub: JwkP256T,
): Promise<{ ok: true; cert: ActDeviceCertT } | { ok: false; reason: 'bad_cert' }> {
  const parsed = ActDeviceCert.safeParse(raw)
  if (!parsed.success || !(await verifyOwnerFrame(raw as Record<string, unknown>, devicePub)))
    return { ok: false, reason: 'bad_cert' }
  return { ok: true, cert: parsed.data }
}

export function actCardSigningInput(f: {
  device_id: string
  id: string
  ts: string
  grant_osig: string
  cert_osig: string
  body: string
}): string {
  return `${ACT_CARD_DOMAIN}\n${f.device_id}\n${f.id}\n${f.ts}\n${f.grant_osig}\n${f.cert_osig}\n${f.body}`
}

/** Bridge cards whose yes is carried out only from the app's own signed `card.resolve`. */
export const APP_SIGNED_PAYLOADS = [
  'permission_mode',
  'update_resend',
  'thread_offer',
  'session_error',
  'peer_address',
  'screen_allow',
  'slack_send',
  'run_now',
  PAGE_SHARE_PAYLOAD_KEY,
] as const

/**
 * True for a card a notification cannot approve whatever signed the tap: a menu card (its answer is a chosen button, which
 * one Approve cannot say), a permission card whose yes opens more than its call says, a permission card the app shows no Allow on (a repeated request id), any
 * card with words the notification takes out as a link code (a yes would cover them unseen), and the bridge's own cards
 * that need the app's signed frame (a screen consent, which the Mac app verifies itself; a permission-mode change;
 * talos-app commands; the bridge's resend and address questions; and a Slack reply, whose approved text a notification cannot show in full). Every card kind an agent can make is answerable
 * when none of its words are taken out.
 */
export function actCertAppOnly(card: Omit<PermissionAllowView, 'state'>): boolean {
  if (card.kind === 'dialog' || card.kind === 'secret' || card.kind === 'undo') return true
  if (card.fields.some((f) => f.key === CLI_FIELD_KEY)) return true
  // a card the Mac's ledger holds is pending, so it is judged as such (the Mac's copy carries no state)
  if (card.kind === 'permission' && !permissionCardAllowsPrimary({ ...card, state: 'pending' })) return true
  if (permissionOpensOf(card) !== null) return true // the sentence about it stands on the card's face alone
  if (cardWords(card).hides) return true
  const p = card.payload as Record<string, unknown> | null | undefined
  return (
    typeof p === 'object' && p !== null && APP_SIGNED_PAYLOADS.some((k) => typeof p[k] === 'object' && p[k] !== null)
  )
}

/** Reference signer (the phone's page does this with its non-extractable device key). */
export async function signActDeviceCert(args: {
  deviceId: string
  devicePrivateKey: CryptoKey
  actPub: string
  nowMs: number
  nonce?: string
}): Promise<ActDeviceCertT> {
  return signOwnerFrame(
    {
      v: 1 as const,
      type: 'native.act_device' as const,
      device_id: args.deviceId,
      act_pub: args.actPub,
      ts: new Date(args.nowMs).toISOString(),
      nonce: args.nonce ?? b64urlEncode(globalThis.crypto.getRandomValues(new Uint8Array(18))),
    },
    args.devicePrivateKey,
  )
}
