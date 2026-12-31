import { webRoutes as routes, SESSION_PROOF_CODE_ID, signDeviceProof } from '@talos-app/protocol'
import { loadDeviceKey } from '../../lib/deviceKey.ts'
import { createHttp } from '../../lib/http.ts'
import type { Storage } from '../../lib/storage.ts'

const http = createHttp()

/**
 * An open browser proves its device key without signing out (the relay only asks for a proof at sign-in, and a browser that
 * stays signed in never signs in again). Run once per page load by the session gate. The relay answers `proven` when there
 * is nothing to do. Resolves true when the device is proven afterwards, false when it could not be (no key here, the key
 * is not the one this session is attached to, the network). A failure is returned, not thrown: the app works as before and
 * Settings shows "Key not verified" until a later load succeeds.
 */
export async function proveDeviceInPlace(storage: Storage): Promise<boolean> {
  try {
    const key = await loadDeviceKey(storage)
    if (!key) return false
    const opts = await http.json<{ challenge?: string; proven?: boolean }>('POST', routes.deviceProveOptions.path, {})
    if (opts.proven) return true
    if (!opts.challenge) return false
    const sig = await signDeviceProof(key.privateKey, {
      nonce: opts.challenge,
      codeId: SESSION_PROOF_CODE_ID,
      deviceId: key.deviceId,
    })
    await http.json('POST', routes.deviceProve.path, { nonce: opts.challenge, sig })
    return true
  } catch {
    return false
  }
}
