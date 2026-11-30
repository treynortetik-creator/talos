// @vitest-environment jsdom
// A stored device key the browser cannot read is not a missing one. WebKit answers `null` (no error) for a saved row whose
// CryptoKey it cannot unwrap (it needs a Keychain item to do so); a row that was never saved answers `undefined`.
import { newEnrollCode } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runEnrollment } from '../../src/features/auth/passkeys.ts'
import { startOwnerClient } from '../../src/features/auth/startClient.ts'
import { DeviceKeyUnreadableError, ensureDeviceKey, loadDeviceKey } from '../../src/lib/deviceKey.ts'
import type { SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

afterEach(() => vi.restoreAllMocks())

/** Memory storage whose first `fails` reads of the key answer as WebKit does for a row it cannot read. */
async function unreadableFor(fails: number, bad: unknown = null) {
  const inner = createMemoryStorage()
  const key = await ensureDeviceKey(inner)
  let left = fails
  let puts = 0
  const storage: Storage = {
    ...inner,
    async get<T>(store: Parameters<Storage['get']>[0], k: string) {
      if (store === 'keys' && left > 0) {
        left--
        return bad as T
      }
      return inner.get<T>(store, k)
    },
    async put(store, k, v) {
      if (store === 'keys') puts++
      return inner.put(store, k, v)
    },
  }
  return { storage, inner, key, puts: () => puts }
}

const clientOn = (storage: Storage) => ({
  deviceKey: () => loadDeviceKey(storage),
  start: vi.fn(async () => {}),
})
const noPause = async () => {}
const run = (storage: Storage, pinned: boolean, client = clientOn(storage)) =>
  startOwnerClient({ client, storage, pinned, isGone: () => false, pause: noPause })

describe('a device key that cannot be read', () => {
  it.each([
    ['null', null],
    ['a row without its private key', { deviceId: 'dev_1', publicJwk: {}, privateKey: null }],
  ])('%s is a failed read, never "no key"', async (_name, bad) => {
    const { storage } = await unreadableFor(1, bad)
    await expect(loadDeviceKey(storage)).rejects.toThrow(/could not be read/)
  })

  it('a row that was never saved is "no key"', async () => {
    expect(await loadDeviceKey(createMemoryStorage())).toBeNull()
  })

  it('is never replaced by a new key', async () => {
    const { storage, inner, key, puts } = await unreadableFor(10)
    await expect(ensureDeviceKey(storage)).rejects.toThrow(/could not be read/)
    expect(puts()).toBe(0)
    expect((await loadDeviceKey(inner))?.deviceId).toBe(key.deviceId)
  })

  it.each([true, false])('is read again and the app starts once it reads (pinned: %s)', async (pinned) => {
    const { storage } = await unreadableFor(2)
    expect(await run(storage, pinned)).toBe('started')
  })

  it('that stays unreadable is reported as such, never as "no key"', async () => {
    const { storage } = await unreadableFor(1000)
    expect(await run(storage, true)).toBe('key')
  })

  it('an empty answer on a session the server says is paired is read again before it is believed', async () => {
    const { key } = await unreadableFor(0)
    const client = {
      deviceKey: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(key),
      start: vi.fn(async () => {}),
    }
    expect(await run(createMemoryStorage(), true, client)).toBe('started')
  })

  it('a key that really is gone still ends in "no key", paired session or not', async () => {
    expect(await run(createMemoryStorage(), true)).toBe('no-key')
    expect(await run(createMemoryStorage(), false)).toBe('no-key')
  })

  it('a hidden app waits to be in front before it reads again', async () => {
    const { storage } = await unreadableFor(1)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const client = clientOn(storage)
    let result: string | null = null
    const done = startOwnerClient({ client, storage, pinned: true, isGone: () => false }).then((r) => {
      result = r
    })
    await new Promise((r) => setTimeout(r, 20)) // timing-ok: nothing is scheduled while hidden, so this only lets reads settle
    expect(result).toBeNull()
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await done
    expect(result).toBe('started')
  })
})

describe('pairing with a new link on a phone whose key never reads', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('replaces that key, and only then', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ signed_in: true, device_pinned: false })),
    )
    const key = await ensureDeviceKey(createMemoryStorage())
    const ensureDevice = vi.fn(async (opts?: { replace?: boolean }) => {
      if (!opts?.replace) throw new DeviceKeyUnreadableError()
      return key
    })
    const done = await runEnrollment(newEnrollCode(), { ensureDevice } as unknown as SocketClient)
    expect(done.deviceId).toBe(key.deviceId)
    expect(ensureDevice.mock.calls).toEqual([[], [{ replace: true }]])
  })
})
