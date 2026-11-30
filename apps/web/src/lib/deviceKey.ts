// The per-storage-jar device key (spec 3.5): ECDSA P-256, non-extractable, stored as a CryptoKey in IndexedDB.
import { createDeviceKey, type DeviceKey } from '@talos-app/protocol'
import type { Storage } from './storage.ts'

const KEY = 'device'

export async function loadDeviceKey(storage: Storage): Promise<DeviceKey | null> {
  const k = await storage.get<DeviceKey>('keys', KEY)
  return k?.privateKey && k.publicJwk && k.deviceId ? k : null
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

export async function deleteDeviceKey(storage: Storage): Promise<void> {
  await storage.del('keys', KEY)
}
