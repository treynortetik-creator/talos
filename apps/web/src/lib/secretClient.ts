// The client's seam for the private card for a password or key (packages/protocol/src/secret-card.ts, #2464). One signed
// `secret.give` carries the owner's sealed entry; `secret.keys` is Settings' list, replace and delete. The value is a plain
// argument to `give` and nothing else: it is sealed there, never stored, logged, queued or put into an error.
import type { SecretKeyRowT } from '@talos-app/protocol'

/** What a private card (or a replacement field in Settings) tells the page about where the value goes. */
export type SecretTarget = {
  cardId: string
  /** The real name, WEATHER_API_KEY. */
  name: string
  /** The agent's name as the owner reads it. */
  agent: string
  /** The card's own public key (raw, base64url). */
  pub: string
}

export type SecretAnswer = { state: 'saved' | 'refused'; text: string }

export type SecretPrepared = SecretTarget & { path: string }

export interface SecretClient {
  /** The relay carries these frames and the Mac is reachable. When false a value is not sent: it stays in its field. */
  available(): boolean
  /** Seals `value` for the card's key, signs and sends it, never queued. Rejects with `TalosClientError` when it did not go. */
  give(target: SecretTarget, value: string): Promise<SecretAnswer>
  list(): Promise<SecretKeyRowT[]>
  /** A fresh private field for replacing a saved key. */
  prepare(row: Pick<SecretKeyRowT, 'agent_key' | 'name'>): Promise<SecretPrepared>
  /** A fresh private field for a key the owner pasted in `threadId` and calls `label`. Only for a Mac and relay that take it (useSaveKey). */
  prepareNew(threadId: string, label: string): Promise<SecretPrepared>
  remove(row: Pick<SecretKeyRowT, 'agent_key' | 'name'>): Promise<string>
}
