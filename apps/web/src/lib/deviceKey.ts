// The per-storage-jar device key (spec 3.5): ECDSA P-256, non-extractable, stored as a CryptoKey in IndexedDB.
import { createDeviceKey, type DeviceKey } from '@talos-app/protocol'
import { macFingerprint } from './macInfo.ts'
import type { Storage } from './storage.ts'

const KEY = 'device'

/** A key is saved here and this read could not give it back. Not the same as having none: read again, never replace it. */
export class DeviceKeyUnreadableError extends Error {
  constructor() {
    super("This device's saved key could not be read.")
    this.name = 'DeviceKeyUnreadableError'
  }
}

/**
 * The stored key, or null when none was ever saved (the browser answers `undefined`). Any other answer without a whole key
 * is a failed read and throws: WebKit gives `null`, with no error, for a saved row whose CryptoKey it cannot unwrap (that
 * needs an item from the system Keychain, which is not always readable).
 */
export async function loadDeviceKey(storage: Storage): Promise<DeviceKey | null> {
  const k = await storage.get<DeviceKey | null>('keys', KEY)
  if (k === undefined) return null
  if (k?.privateKey && k.publicJwk && k.deviceId) return k
  throw new DeviceKeyUnreadableError()
}

/**
 * Read-or-create, one winner. Two tabs on a fresh install both read "no key" and both created one; the later write won
 * and the identity switched on the next reload. The whole read-or-create now runs under one origin-wide lock (Web Locks,
 * in every target browser: Safari and iOS 15.4 and up, the app shell is iOS 17), and the loser re-reads under the lock
 * and takes the winner's key. Where `navigator.locks` is missing (a test DOM), creators in this page queue one behind
 * the other instead.
 */
const LOCK_NAME = 'talos-device-key'
const queues = new WeakMap<Storage, Promise<unknown>>()

async function underLock<T>(storage: Storage, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks && typeof locks.request === 'function') return await locks.request(LOCK_NAME, fn)
  const prev = queues.get(storage) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  queues.set(
    storage,
    run.catch(() => {}),
  )
  return await run
}

export async function ensureDeviceKey(storage: Storage): Promise<DeviceKey> {
  const existing = await loadDeviceKey(storage)
  if (existing) return existing
  return await underLock(storage, async () => {
    const winner = await loadDeviceKey(storage) // another tab may have created it while this one waited
    if (winner) return winner
    const created = await createDeviceKey()
    await storage.put('keys', KEY, created)
    return created
  })
}

const MAC = 'mac'
/** The fingerprint of the Mac's key, from the setup link this device was paired with. It is public; what counts is that it came with the link. */
export const saveMacKey = (storage: Storage, fp: string): Promise<void> => storage.put('keys', MAC, fp)
/** The iPhone app has its own, and checks the Mac with it. A device paired before this was kept has none. */
export const loadMacKey = async (storage: Storage): Promise<string | undefined> =>
  (await macFingerprint()) ?? (await storage.get<string>('keys', MAC))

export async function deleteDeviceKey(storage: Storage): Promise<void> {
  await storage.del('keys', KEY)
}
