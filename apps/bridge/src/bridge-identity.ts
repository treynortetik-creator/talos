// What a bridge signs with and dials, as ids and addresses only (never the key itself): a join that changes it must start a new bridge (#1415).
import { readFileSync } from 'node:fs'
import { type BridgePaths, parseEnvFile } from './config.ts'
import { readKeyPublic } from './keys.ts'

/** The key (its id) and the relay address this computer signs with and dials now; the key part is empty when there is no key. */
export async function bridgeIdentity(p: BridgePaths): Promise<{ key: string; url: string }> {
  let url = ''
  try {
    url = parseEnvFile(readFileSync(p.envFile, 'utf8')).TALOS_APP_RELAY_URL ?? ''
  } catch {
    // no bridge.env yet
  }
  let key = ''
  try {
    key = readKeyPublic(p.bridgeKey)?.keyId ?? '' // the public id only: the private key is never imported here
  } catch {
    // not a key file: no key
  }
  return { key, url }
}
