import { signJoinMarker, verifyJoinMarker } from '@talos-app/protocol'
import type { BridgePaths } from './config.ts'
import { type KeyMaterial, loadKeyFile } from './keys.ts'

/** The kept private key must still sign for the public key that was enrolled. */
export async function restorableKey(p: BridgePaths): Promise<KeyMaterial | undefined> {
  const key = await loadKeyFile(p.bridgeKeyReplaced)
  if (!key) return undefined
  const probe = 'check saved key'
  const sig = await signJoinMarker(key.privateKey, probe)
  return (await verifyJoinMarker(key.publicKeyB64, probe, sig)) ? key : undefined
}
