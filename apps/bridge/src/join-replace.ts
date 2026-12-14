// What `talos-app join` sends to POST /bridge/join, and how it words a refusal. With --replace on the server this Mac already works
// with, the key it holds now vouches for the new one (the proof names the host, the code and the new key), so the relay can swap keys
// without taking the word of whoever holds the invite. A relay has no use for a proof from a key made for another server.
import { signJoin, signJoinReplace } from '@talos-app/protocol'
import { JOIN_WHY, REASONS } from './join-text.ts'
import { type KeyMaterial, loadKeyFile } from './keys.ts'

type Invite = { host: string; code: string }

/** The join request body. `currentKeyPath` is the key file that may vouch (only when replacing on the same server), else undefined. */
export async function joinRequestBody(invite: Invite, key: KeyMaterial, currentKeyPath: string | undefined) {
  let replaceSig: string | undefined
  if (currentKeyPath !== undefined) {
    try {
      const current = await loadKeyFile(currentKeyPath)
      if (current) replaceSig = await signJoinReplace(current.privateKey, invite.host, invite.code, key.publicKeyB64)
    } catch {
      // no readable current key: the join goes without a proof, and the server says what it says
    }
  }
  return {
    v: 1,
    host: invite.host,
    code: invite.code,
    pubkey: key.publicKeyB64,
    sig: await signJoin(key.privateKey, invite.host, invite.code),
    ...(replaceSig === undefined ? {} : { replace_sig: replaceSig }),
  }
}

/** The sentence for a refusal reason. A Mac already connected reads differently once --replace was tried. */
export function refusalWhy(reason: string, replaced: boolean): string | undefined {
  return reason === 'has_mac' && replaced ? JOIN_WHY.hasMacReplace : REASONS[reason]
}
