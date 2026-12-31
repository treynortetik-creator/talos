// The app's calls for a new Mac that wants to take over the agent (relay: src/auth/new-mac.ts).
import { startAuthentication } from '@simplewebauthn/browser'
import { type NewMacStatusT, newMacProofId, webRoutes as routes, signDeviceProof } from '@talos-app/protocol'
import { TalosClientError } from '../../lib/client.ts'
import { loadDeviceKey } from '../../lib/deviceKey.ts'
import { createHttp, HttpError } from '../../lib/http.ts'
import { inShell } from '../../lib/native/shell.ts'
import type { Storage } from '../../lib/storage.ts'

const http = createHttp()
type AuthOpts = Parameters<typeof startAuthentication>[0]['optionsJSON']

export const OVER = 'This request is over. Nothing changed.'
const NOT_CONFIRMED = 'That was not confirmed. Nothing changed.'
const NO_PASSKEY_HERE =
  "This app can't ask for your passkey here. Open Talos in the browser of a connected phone or computer and answer there."

/** What went wrong, for the person. */
export function newMacTrouble(e: unknown): string {
  if (e instanceof TalosClientError && e.code === 'rate_limited') return e.message
  const code = e instanceof HttpError ? (e.body as { error?: string } | null | undefined)?.error : undefined
  if (code === 'gone') return OVER
  if (code === 'other_asking')
    return 'Another Mac is asking already. Say No to it on a connected device, or wait ten minutes. Then start again.'
  if (code === 'too_many') return 'A new Mac asked three times in the last hour. Wait an hour, then start again.'
  if (code === 'no_device')
    return 'No phone or browser is connected to your agent anymore, so none can say yes. Talos on this Mac says what you can do.'
  // the iPhone app without Apple's passkey right refuses before it asks anybody, with the same error as a tap on Cancel
  if (code === 'no_passkey' || (inShell() && !(e instanceof HttpError))) return NO_PASSKEY_HERE
  if (code === 'passkey_failed' || code === 'device_proof_invalid') return NOT_CONFIRMED
  if (e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return NOT_CONFIRMED
  return "Talos couldn't reach its server. Try again."
}

export const readNewMac = () => http.json<NewMacStatusT>('GET', routes.newMacStatus.path)
export const sayNo = (id: string) => http.json('POST', routes.newMacAnswer.path, { id, yes: false })

/** The yes: Face ID, Touch ID or the device's password now, and this device's own key over the same request. */
export async function sayYes(storage: Storage, asked: { id: string; pubkey: string }): Promise<void> {
  const optionsJSON = await http.json<AuthOpts>('POST', routes.newMacAnswerOptions.path, { id: asked.id })
  const response = await startAuthentication({ optionsJSON })
  const key = await loadDeviceKey(storage)
  if (!key) throw new Error('no device key')
  const sig = await signDeviceProof(key.privateKey, {
    nonce: optionsJSON.challenge,
    codeId: newMacProofId(asked.id, asked.pubkey),
    deviceId: key.deviceId,
  })
  await http.json('POST', routes.newMacAnswer.path, { id: asked.id, yes: true, response, sig })
}

export type NewMacRef = { id: string; pubkey: string }
/** On the new Mac itself: what its request is called, and the passkey challenge for the owner. */
export const newMacSignIn = (ref: NewMacRef) =>
  http.json<{ options: AuthOpts; name: string }>('POST', routes.newMacSignInOptions.path, ref)

export async function signInForNewMac(ref: NewMacRef): Promise<void> {
  const { options } = await newMacSignIn(ref)
  const response = await startAuthentication({ optionsJSON: options })
  await http.json('POST', routes.newMacSignIn.path, { ...ref, response })
}
