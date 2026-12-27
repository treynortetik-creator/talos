// `talos-app join --ask --host <host>`: this Mac has no key the server knows and no invite, so it asks to take the old Mac's place. It shows
// a page to sign in on and four words, and waits until a connected device answered. The words come from this Mac's OWN key and never from
// the server's answer, so another computer's request shows other words. What follows a yes is the ordinary join (join-cli.ts).
import {
  deviceIdFromJwk,
  NEW_MAC_DEVICES_MAX,
  NEW_MAC_TTL_MS,
  NewMacDevice,
  type NewMacDeviceT,
  newMacPage,
  newMacWords,
  signNewMac,
} from '@talos-app/protocol'
import type { DeviceStore } from './devices.ts'
import { JOIN_WHY } from './join-text.ts'
import { readJsonCapped } from './json-capped.ts'
import type { KeyMaterial } from './keys.ts'
import { blockedWhy, timeLimit } from './mac-network.ts'

const POLL_MS = 3000
const REQUEST_MS = 20_000

/** What the Mac app shows while it waits: the page to open in the browser of this Mac, and the four words. */
export type NewMacShown = { url: string; words: string[]; expires_at: string }
export type NewMacAsk = { name: string; show: (s: NewMacShown) => void; sleep: (ms: number) => Promise<void> }

type Answer = {
  ok?: unknown
  id?: unknown
  nonce?: unknown
  state?: unknown
  expires_at?: unknown
  no_device?: unknown
  reason?: unknown
  devices?: unknown
}

const REFUSED: Record<string, string> = {
  wrong_host: JOIN_WHY.askWrongHost,
  no_mac: JOIN_WHY.askNoMac,
  fixed_key: JOIN_WHY.askFixedKey,
  gone: JOIN_WHY.askExpired,
}

/** `all`: every id the relay named, also of an entry that is not trusted; absent when the list may not be the whole one. */
export type Connected = { devices: NewMacDeviceT[]; all?: Set<string> }

function wholeList(b: Answer): Set<string> | undefined {
  // the relay cuts the list at the limit; an entry without an id could be any device
  if (!Array.isArray(b.devices) || b.devices.length === 0 || b.devices.length >= NEW_MAC_DEVICES_MAX) return undefined
  const ids = b.devices.map((d: { id?: unknown } | null) => d?.id)
  return ids.every((id) => typeof id === 'string') ? new Set(ids) : undefined
}

/** The devices the relay names after a yes, each only when its id is the one of its key. */
async function devicesOf(b: Answer): Promise<Connected> {
  const out: NewMacDeviceT[] = []
  for (const d of Array.isArray(b.devices) ? b.devices.slice(0, NEW_MAC_DEVICES_MAX) : []) {
    const r = NewMacDevice.safeParse(d)
    if (r.success && (await deviceIdFromJwk(r.data.pubkey_jwk)) === r.data.id) out.push(r.data)
  }
  const all = wholeList(b)
  return { devices: out, ...(all ? { all } : {}) }
}

/**
 * The connected devices stay connected: this Mac trusts them from now on, on the relay's word and only in this moment. The owner sees the
 * list right after, with Remove at each. A device this Mac knows already, a removed one too, is left as it is; one it trusts from before
 * that is no longer connected goes.
 */
export function trustConnected(store: DeviceStore, { devices, all }: Connected, at: string): void {
  if (all) store.drop((d) => !d.revoked_at && !all.has(d.id))
  for (const d of devices) if (!store.get(d.id)) store.pin(d, at)
}

/** The connected devices after a yes; otherwise the sentence that says why not. */
export async function askToTakeOver(
  server: { origin: string; host: string },
  key: KeyMaterial,
  ask: NewMacAsk,
  fetchFn: typeof fetch,
): Promise<string | Connected> {
  /** The network itself turned the last request away. */
  let blocked: string | undefined
  const post = async (id: string): Promise<{ status: number; body: Answer | null } | null> => {
    const r = { host: server.host, pubkey: key.publicKeyB64, ts: Math.floor(Date.now() / 1000), id, name: ask.name }
    try {
      const res = await fetchFn(`${server.origin}/bridge/new-mac`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ v: 1, ...r, sig: await signNewMac(key.privateKey, r) }),
        redirect: 'error',
        signal: timeLimit(REQUEST_MS),
      })
      return { status: res.status, body: (await readJsonCapped(res)) as Answer | null }
    } catch (e) {
      blocked = blockedWhy(e, server.host)
      return null
    }
  }
  const first = await post('')
  if (!first) return blocked ?? JOIN_WHY.noAnswer
  if (first.status === 429) return JOIN_WHY.askTooMany
  const b = first.body
  if (first.status === 404 || first.status === 405) return JOIN_WHY.askOlder
  if (b?.ok !== true) return (typeof b?.reason === 'string' && REFUSED[b.reason]) || JOIN_WHY.unreachable
  if (b.state === 'yes') return devicesOf(b) // an earlier yes whose answer never arrived; the join checks it with a signed request
  if (typeof b.id !== 'string' || typeof b.nonce !== 'string' || b.id === '') return JOIN_WHY.unreachable
  const { id, nonce } = b
  ask.show({
    url: `${server.origin}${newMacPage(id, key.publicKeyB64)}`,
    words: newMacWords({ id, nonce, pubkey: key.publicKeyB64 }),
    expires_at: typeof b.expires_at === 'string' ? b.expires_at : '',
  })
  // a little longer than the server gives it, so the server's own word ends the wait and a lost connection does not
  for (let waited = 0; waited <= NEW_MAC_TTL_MS + 60_000; waited += POLL_MS) {
    await ask.sleep(POLL_MS)
    const now = (await post(id))?.body
    if (now?.ok === false && now.reason === 'gone') return JOIN_WHY.askExpired
    if (now?.ok !== true) continue // a hiccup, or asked too often: again in a moment
    if (now.state === 'yes') return devicesOf(now)
    if (now.state === 'no') return JOIN_WHY.askNo
    if (now.state === 'expired') return JOIN_WHY.askExpired
    if (now.no_device === true) return JOIN_WHY.askNoDevice
  }
  return JOIN_WHY.askExpired
}
