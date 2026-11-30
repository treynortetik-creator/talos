// @vitest-environment node
// Two tabs on a fresh install: both read "no key" before either writes. The device key is created once and both tabs end
// with the same one, so the identity does not switch on the next reload.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureDeviceKey, loadDeviceKey } from '../src/lib/deviceKey.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

/** A storage whose reads of the key all answer before any write lands, as two tabs reading at the same moment do. */
function slowReads(): { storage: Storage; puts: () => number } {
  const inner = createMemoryStorage()
  let puts = 0
  const storage: Storage = {
    ...inner,
    async get<T>(store: Parameters<Storage['get']>[0], key: string) {
      const v = await inner.get<T>(store, key)
      await new Promise((r) => setTimeout(r, 15)) // timing-ok: a read that takes a moment, so both tabs read before a write
      return v
    },
    async put(store, key, value) {
      if (store === 'keys') puts++
      await new Promise((r) => setTimeout(r, 5)) // timing-ok: a write that takes a moment
      return inner.put(store, key, value)
    },
  }
  return { storage, puts: () => puts }
}

afterEach(() => vi.unstubAllGlobals())

describe('ensureDeviceKey across tabs', () => {
  it('two concurrent creators end with one key, and both use it (Web Locks)', async () => {
    expect(typeof navigator.locks?.request).toBe('function')
    const { storage, puts } = slowReads()
    const [a, b] = await Promise.all([ensureDeviceKey(storage), ensureDeviceKey(storage)])
    expect(a.deviceId).toBe(b.deviceId)
    expect(puts()).toBe(1)
    expect((await loadDeviceKey(storage))?.deviceId).toBe(a.deviceId)
  })

  it('without navigator.locks, creators in one page queue and still end with one key', async () => {
    vi.stubGlobal('navigator', {})
    const { storage, puts } = slowReads()
    const [a, b, c] = await Promise.all([ensureDeviceKey(storage), ensureDeviceKey(storage), ensureDeviceKey(storage)])
    expect(new Set([a.deviceId, b.deviceId, c.deviceId]).size).toBe(1)
    expect(puts()).toBe(1)
  })

  it('a key that is already stored is returned without taking the lock or writing', async () => {
    const { storage, puts } = slowReads()
    const first = await ensureDeviceKey(storage)
    const again = await ensureDeviceKey(storage)
    expect(again.deviceId).toBe(first.deviceId)
    expect(puts()).toBe(1)
  })
})
